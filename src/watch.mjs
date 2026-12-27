import fs from 'node:fs';
import path from 'node:path';
import { createEdgeRunner } from './coordinator/runner.mjs';

const TEST_FILE_PATTERN = /\.(test|spec)\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/;
const IGNORED_PATH_SEGMENTS = ['node_modules', '.edge-test-cache', '.git', 'coverage', 'dist', 'build'];
const FULL_RELOAD_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'jsconfig.json',
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
  'vite.config.mjs',
  'jest.config.js',
  'jest.config.cjs',
  'jest.config.mjs',
  'jest.config.ts',
  'jest.config.json',
  'edge-test.config.mjs',
  'edge-test.config.js',
  'edge-test.config.json',
]);

function shouldIgnoreWatchPath(relOrAbs) {
  const parts = String(relOrAbs || '')
    .replace(/\\/g, '/')
    .split('/');
  return parts.some((seg) => IGNORED_PATH_SEGMENTS.includes(seg));
}

/**
 * Resolve which test files need to re-run for a batch of changed files in watch mode.
 * Works seamlessly across both fast-lane (pooled jsdom / pure V8) and heavy-lane tests.
 */
export function resolveWatchImpactedFiles(runner, changedPaths = [], fallbackTargets = []) {
  const rootDir = runner.config.rootDir;
  const absChanged = Array.from(
    new Set(
      (changedPaths || [])
        .filter(Boolean)
        .map((p) => path.resolve(rootDir, p))
    )
  );
  const changedRelPaths = absChanged.map((p) => path.relative(rootDir, p).replace(/\\/g, '/'));

  if (absChanged.length === 0) {
    return { mode: 'full', targets: fallbackTargets, changedRelPaths };
  }

  runner.invalidateFiles(absChanged);

  const hasConfigChange = absChanged.some((p) => FULL_RELOAD_BASENAMES.has(path.basename(p)));
  if (hasConfigChange || runner.fileCatalog.size === 0) {
    return { mode: 'full', targets: fallbackTargets, changedRelPaths };
  }

  const impacted = new Set();
  for (const absPath of absChanged) {
    for (const tf of runner.getImpactedTestFiles(absPath)) {
      if (fs.existsSync(tf)) impacted.add(tf);
    }
    if (TEST_FILE_PATTERN.test(absPath) && fs.existsSync(absPath)) {
      impacted.add(absPath);
    }
  }

  if (impacted.size === 0) {
    return { mode: 'none', targets: [], changedRelPaths };
  }

  return { mode: 'incremental', targets: Array.from(impacted), changedRelPaths };
}

/**
 * Persistent Watch Mode controller with warm V8 Isolate Pool, pooled jsdom/happy-dom,
 * zero-config `--hybrid` routing, non-dropping queued change batches, and TTY shortcuts.
 */
export async function startWatchMode(targets = [], opts = {}, { renderReport } = {}) {
  const runner = await createEdgeRunner(opts);
  await runner.start();

  const cfg = runner.config;
  const autoSources = Array.isArray(cfg._autoConfigSources) && cfg._autoConfigSources.length > 0
    ? ` · auto-config=[${cfg._autoConfigSources.join(', ')}]`
    : '';
  console.log(
    `\n[edge-test watch] Warm V8 Isolate Pool ready (isolates=${cfg.isolates}, env=${cfg.environment}, hybrid=${Boolean(cfg.hybrid)}${autoSources}). Running initial suite...`
  );

  let lastResult = await runner.run(targets);
  if (renderReport) renderReport(lastResult, opts);
  let lastTargets = targets;
  let lastFailedFiles = extractFailedFiles(lastResult);

  let debounceTimer = null;
  const pendingChanges = new Set();
  let running = false;
  let rerunQueued = false;
  let closed = false;

  const printShortcuts = () => {
    if (process.stdin.isTTY) {
      console.log(
        '[edge-test watch] Waiting for file changes... (keys: [a] run all · [f] failed only · [r] rerun last · [q] quit)'
      );
    }
  };

  const executeTargets = async (nextTargets, label) => {
    if (closed) return;
    running = true;
    const t0 = performance.now();
    console.log(`\n[edge-test watch] ${label}`);
    try {
      const res = await runner.run(nextTargets);
      lastResult = res;
      lastTargets = nextTargets;
      lastFailedFiles = extractFailedFiles(res);
      if (renderReport) renderReport(res, opts);
      const elapsedMs = (performance.now() - t0).toFixed(1);
      const laneInfo = res.hybrid?.enabled
        ? ` (fast=${res.hybrid.fastFiles} in ${res.hybrid.fastWallMs}ms, heavy=${res.hybrid.heavyFiles} in ${res.hybrid.heavyWallMs}ms)`
        : '';
      console.log(`[edge-test watch] Done in ${elapsedMs}ms${laneInfo}.`);
    } catch (err) {
      console.error('[edge-test watch] Error:', err);
    } finally {
      running = false;
      if (rerunQueued && !closed) {
        rerunQueued = false;
        await flushPendingChanges();
      } else if (!closed) {
        printShortcuts();
      }
    }
  };

  const flushPendingChanges = async () => {
    if (closed) return;
    if (running) {
      rerunQueued = true;
      return;
    }
    const batch = Array.from(pendingChanges);
    pendingChanges.clear();
    if (batch.length === 0) return;

    const plan = resolveWatchImpactedFiles(runner, batch, targets);
    if (plan.mode === 'none') {
      console.log(
        `\n[edge-test watch] Change in ${plan.changedRelPaths.slice(0, 3).join(', ')} -> 0 impacted test files.`
      );
      printShortcuts();
      return;
    }

    const label =
      plan.mode === 'full'
        ? `Config/project change (${plan.changedRelPaths.slice(0, 2).join(', ')}) -> re-running full suite...`
        : `Change in ${plan.changedRelPaths.slice(0, 3).join(', ')} -> re-running ${plan.targets.length} impacted file(s) in warm isolates...`;
    await executeTargets(plan.targets, label);
  };

  let watcher;
  try {
    watcher = fs.watch(cfg.rootDir, { recursive: true }, (_, filename) => {
      if (!filename || closed) return;
      if (shouldIgnoreWatchPath(filename)) return;
      pendingChanges.add(path.resolve(cfg.rootDir, filename));
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        flushPendingChanges().catch((err) => console.error('[edge-test watch] Error:', err));
      }, 60);
    });
  } catch (err) {
    console.warn(`[edge-test watch] Recursive fs.watch unavailable (${err.message}); falling back to top-level watch.`);
    watcher = fs.watch(cfg.rootDir, (_, filename) => {
      if (!filename || closed || shouldIgnoreWatchPath(filename)) return;
      pendingChanges.add(path.resolve(cfg.rootDir, filename));
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        flushPendingChanges().catch((e) => console.error('[edge-test watch] Error:', e));
      }, 60);
    });
  }

  const shutdown = async () => {
    if (closed) return;
    closed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    try {
      watcher.close();
    } catch {
      // ignore
    }
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
      try {
        process.stdin.setRawMode(false);
        process.stdin.pause();
      } catch {
        // ignore
      }
    }
    await runner.close();
    process.exit(0);
  };

  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (key) => {
      if (key === '\u0003' || key === 'q' || key === 'Q') {
        shutdown();
        return;
      }
      if (running) return;
      if (key === 'a' || key === 'A') {
        executeTargets(targets, 'Manual trigger [a] -> re-running all tests...');
      } else if (key === 'f' || key === 'F') {
        if (lastFailedFiles.length === 0) {
          console.log('\n[edge-test watch] No failing test files from the last run.');
          printShortcuts();
        } else {
          executeTargets(lastFailedFiles, `Manual trigger [f] -> re-running ${lastFailedFiles.length} failing file(s)...`);
        }
      } else if (key === 'r' || key === 'R') {
        executeTargets(lastTargets, 'Manual trigger [r] -> re-running last targets...');
      }
    });
  }

  printShortcuts();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { runner, watcher, shutdown };
}

function extractFailedFiles(result) {
  if (!result || !Array.isArray(result.files)) return [];
  return result.files
    .filter((f) => Boolean(f.fileError) || (f.tests || []).some((t) => t.status === 'failed'))
    .map((f) => f.filePath)
    .filter(Boolean);
}
