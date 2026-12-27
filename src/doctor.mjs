import path from 'node:path';
import { loadConfig } from './config.mjs';
import { discoverProjectConfig } from './auto-config.mjs';
import { discoverTestFiles } from './discovery.mjs';
import { resolveHostTranspiler } from './compiler/transformer.mjs';
import { resolveHostDom } from './sandbox/dom-env.mjs';
import {
  detectHeavyRunner,
  detectVitestCoverageProvider,
  loadHybridFallbackCache,
  partitionTestFiles,
} from './coordinator/hybrid-router.mjs';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  reset: useColor ? '\x1b[0m' : '',
  bold: useColor ? '\x1b[1m' : '',
  dim: useColor ? '\x1b[2m' : '',
  red: useColor ? '\x1b[31m' : '',
  green: useColor ? '\x1b[32m' : '',
  yellow: useColor ? '\x1b[33m' : '',
  cyan: useColor ? '\x1b[36m' : '',
  magenta: useColor ? '\x1b[35m' : '',
  gray: useColor ? '\x1b[90m' : '',
};

/**
 * Zero-cost static dry-run diagnostic (`edge-test doctor` / `--hybrid --explain`).
 * Inspects auto-discovered config, host transpiler/DOM/heavy-runner capabilities,
 * and exact fast-vs-heavy file routing without executing any tests.
 */
export async function diagnoseProject(targets = [], overrides = {}) {
  const rootDir = path.resolve(overrides.rootDir || process.cwd());
  const autoDiscovered = discoverProjectConfig(rootDir);
  const config = await loadConfig({
    ...overrides,
    rootDir,
    hybrid: true,
    autoConfig: overrides.autoConfig ?? true,
  });

  const transpilerInfo = resolveHostTranspiler(rootDir);
  const jsdomInfo = resolveHostDom(rootDir, 'jsdom');
  const happyDomInfo = resolveHostDom(rootDir, 'happy-dom');
  let heavyRunnerInfo;
  try {
    heavyRunnerInfo = detectHeavyRunner(rootDir, config);
  } catch (err) {
    heavyRunnerInfo = { kind: config.heavyRunner || 'missing', bin: null, error: err.message };
  }
  const heavyCoverageProvider =
    heavyRunnerInfo.kind === 'jest'
      ? 'built-in'
      : heavyRunnerInfo.kind === 'vitest'
        ? detectVitestCoverageProvider(rootDir)
        : null;

  const fallbackMemo = config.hybridFallback !== false ? loadHybridFallbackCache(config.cacheDir) : {};
  const discovered = discoverTestFiles(targets, config);
  const { fast, heavy, routingReasons } = partitionTestFiles(discovered, config, fallbackMemo);

  const totalFiles = discovered.length;
  const fastPct = totalFiles > 0 ? Number(((fast.length / totalFiles) * 100).toFixed(1)) : 100;
  const heavyPct = totalFiles > 0 ? Number(((heavy.length / totalFiles) * 100).toFixed(1)) : 0;

  const files = [...fast, ...heavy]
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .map((e) => ({
      relPath: e.relPath,
      lane: e.lane,
      reason: e.laneReason,
      environment: e.directives?.environment || config.environment || 'node',
    }));

  const recommendations = [];
  if (routingReasons['ext:.tsx:no-transpiler'] || routingReasons['ext:.jsx:no-transpiler']) {
    recommendations.push('Install `esbuild` (or `@swc/core`) in devDependencies to run .tsx/.jsx tests in the fast V8 isolate lane.');
  }
  if (!jsdomInfo && !happyDomInfo && (autoDiscovered.environment === 'jsdom' || autoDiscovered.environment === 'happy-dom')) {
    recommendations.push('Install `happy-dom` or `jsdom` to enable warm-pooled DOM isolates in the fast lane.');
  }
  if (heavy.length > 0 && heavyRunnerInfo.kind === 'vitest' && !heavyCoverageProvider) {
    recommendations.push('Install `@vitest/coverage-v8` if you want unified fast+heavy LCOV coverage with `--hybrid --coverage`.');
  }
  if (heavyRunnerInfo.error) {
    recommendations.push(`Configured heavy runner "${heavyRunnerInfo.kind}" binary not found in node_modules/.bin — run \`npm install\` or pass \`--heavy-runner=node\`.`);
  } else if (heavy.length > 0 && heavyRunnerInfo.kind === 'node') {
    recommendations.push('No local `vitest` or `jest` binary detected — heavy-lane files will fall back to `node --test`.');
  }

  const suggestedCommands = [];
  if (heavy.length > 0 && fast.length > 0) {
    suggestedCommands.push('edge-test --hybrid --hybrid-parallel');
    suggestedCommands.push('edge-test --watch --hybrid');
  } else if (fast.length > 0) {
    suggestedCommands.push('edge-test --hybrid');
    suggestedCommands.push('edge-test --watch --hybrid');
  }

  return {
    ok: true,
    rootDir,
    nodeVersion: process.version,
    autoConfig: {
      sources: autoDiscovered.sources,
      environment: config.environment,
      setupFiles: config.setupFiles || [],
      aliasCount: Object.keys(config.alias || {}).length,
      targets: config.autoTargets || [],
      customVirtualPrefixes: config.autoVirtualPrefixes || [],
      browserMode: Boolean(config.autoBrowserMode),
    },
    capabilities: {
      transpiler: transpilerInfo ? transpilerInfo.kind : 'native',
      domEngines: [happyDomInfo ? 'happy-dom' : null, jsdomInfo ? 'jsdom' : null].filter(Boolean),
      pooledDomFastLane: Boolean(config.fastDom !== false && (happyDomInfo || jsdomInfo)),
      heavyRunner: heavyRunnerInfo.kind,
      heavyRunnerInstalled: Boolean(heavyRunnerInfo.bin),
      heavyRunnerBin: heavyRunnerInfo.bin || null,
      heavyCoverageProvider,
      memoizedFallbacks: Object.keys(fallbackMemo).length,
    },
    routing: {
      totalFiles,
      fastFiles: fast.length,
      heavyFiles: heavy.length,
      fastPct,
      heavyPct,
      routingReasons,
    },
    files,
    recommendations,
    suggestedCommands,
  };
}

/**
 * Format a `diagnoseProject()` result into a human-friendly terminal diagnostic report.
 */
export function formatDoctorReport(report, { verbose = false, explain = false } = {}) {
  const lines = [];
  lines.push('');
  lines.push(
    `${c.bold}${c.cyan}edge-test ${explain ? 'hybrid --explain' : 'doctor'}${c.reset} ${c.gray}(${report.rootDir})${c.reset}`
  );
  lines.push(`${c.gray}${'─'.repeat(78)}${c.reset}`);

  // Auto-discovered configuration
  const ac = report.autoConfig;
  lines.push(` ${c.bold}Auto-Discovered Config${c.reset}`);
  lines.push(
    `   Sources:      ${ac.sources.length > 0 ? `${c.green}${ac.sources.join(', ')}${c.reset}` : `${c.gray}none (using defaults)${c.reset}`}`
  );
  lines.push(
    `   Environment:  ${c.cyan}${ac.environment}${c.reset}` +
      (ac.setupFiles.length > 0 ? ` · setupFiles: ${ac.setupFiles.join(', ')}` : '') +
      (ac.aliasCount > 0 ? ` · ${ac.aliasCount} alias(es)` : '')
  );
  if (ac.customVirtualPrefixes.length > 0) {
    lines.push(`   Vite Virtual: ${c.yellow}${ac.customVirtualPrefixes.join(', ')}${c.reset} (auto-routed to heavy lane)`);
  }
  if (ac.browserMode) {
    lines.push(`   Browser Mode: ${c.yellow}enabled${c.reset} (all browser-mode files routed to Vitest)`);
  }

  // Host runtime capabilities
  const cap = report.capabilities;
  lines.push('');
  lines.push(` ${c.bold}Host Capabilities${c.reset}`);
  lines.push(
    `   Node / Transpiler: ${report.nodeVersion} · transpiler=${c.cyan}${cap.transpiler}${c.reset}`
  );
  lines.push(
    `   Pooled DOM Lane:   ${
      cap.pooledDomFastLane
        ? `${c.green}ready${c.reset} (${cap.domEngines.join(', ')})`
        : `${c.gray}disabled / no host DOM engine${c.reset}`
    }`
  );
  lines.push(
    `   Heavy Lane:        ${c.magenta}${cap.heavyRunner}${c.reset}` +
      ` · coverage=${cap.heavyCoverageProvider ? `${c.green}${cap.heavyCoverageProvider}${c.reset}` : `${c.gray}none${c.reset}`}` +
      (cap.memoizedFallbacks > 0 ? ` · ${cap.memoizedFallbacks} memoized fallback(s)` : '')
  );

  // Routing breakdown
  const r = report.routing;
  lines.push('');
  lines.push(` ${c.bold}Hybrid Routing Plan${c.reset} (${r.totalFiles} test file${r.totalFiles === 1 ? '' : 's'})`);
  lines.push(
    `   ${c.green}Fast Lane (V8 Pool):${c.reset}  ${c.bold}${r.fastFiles}${c.reset} file(s) (${r.fastPct}%)`
  );
  lines.push(
    `   ${c.yellow}Heavy Lane (${cap.heavyRunner}):${c.reset}  ${c.bold}${r.heavyFiles}${c.reset} file(s) (${r.heavyPct}%)`
  );
  const reasons = Object.entries(r.routingReasons || {})
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  if (reasons) {
    lines.push(`   Reasons:              ${c.gray}${reasons}${c.reset}`);
  }

  // Per-file listing
  const showAll = verbose || explain;
  if (showAll && report.files.length > 0) {
    lines.push('');
    lines.push(` ${c.bold}Per-File Routing${c.reset}`);
    for (const f of report.files) {
      const badge = f.lane === 'fast' ? `${c.green}[FAST ]${c.reset}` : `${c.yellow}[HEAVY]${c.reset}`;
      lines.push(`   ${badge} ${f.relPath.padEnd(46)} ${c.gray}${f.reason}${c.reset}`);
    }
  } else if (r.heavyFiles > 0) {
    const heavyOnly = report.files.filter((f) => f.lane === 'heavy');
    const preview = heavyOnly.slice(0, 10);
    lines.push('');
    lines.push(` ${c.bold}Heavy-Lane Files${c.reset} ${c.gray}(pass --verbose or --explain to list all ${r.totalFiles} files)${c.reset}`);
    for (const f of preview) {
      lines.push(`   ${c.yellow}[HEAVY]${c.reset} ${f.relPath.padEnd(46)} ${c.gray}${f.reason}${c.reset}`);
    }
    if (heavyOnly.length > preview.length) {
      lines.push(`   ${c.gray}… and ${heavyOnly.length - preview.length} more heavy file(s)${c.reset}`);
    }
  }

  if (report.recommendations.length > 0) {
    lines.push('');
    lines.push(` ${c.bold}${c.yellow}Notes & Tips${c.reset}`);
    for (const rec of report.recommendations) {
      lines.push(`   • ${rec}`);
    }
  }

  if (report.suggestedCommands.length > 0) {
    lines.push('');
    lines.push(` ${c.bold}Ready to Run${c.reset}`);
    for (const cmd of report.suggestedCommands) {
      lines.push(`   ${c.cyan}${cmd}${c.reset}`);
    }
  }

  lines.push(`${c.gray}${'─'.repeat(78)}${c.reset}`);
  lines.push('');
  return lines.join('\n');
}
