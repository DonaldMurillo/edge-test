#!/usr/bin/env node
/**
 * Large Real-World Framework Benchmark: vuejs/core (Vue 3 Core)
 * Exact apples-to-apples pure-Node unit suite across 8 core packages:
 *   shared, reactivity, compiler-core, compiler-dom, compiler-ssr,
 *   runtime-core, runtime-test, server-renderer
 * (Excluding the 11 files marked `@vitest-environment jsdom` and 3 `--expose-gc` files
 *  from Vue's own `unit-gc` project so both runners execute the exact same file list.)
 *
 * Usage:
 *   node benchmarks/vue-bench.mjs [all|edge|vitest-threads|vitest-forks|vitest-vm|vitest-noiso]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner } from '../src/index.mjs';
import { entries as vueAliases } from '/home/antigravity/eval-repos/vue-core/scripts/aliases.js';

const REPO_DIR = '/home/antigravity/eval-repos/vue-core';
const VITEST_BIN = path.join(REPO_DIR, 'node_modules/.bin/vitest');

const TARGET_DIRS = [
  'packages/shared/__tests__',
  'packages/reactivity/__tests__',
  'packages/compiler-core/__tests__',
  'packages/compiler-dom/__tests__',
  'packages/compiler-ssr/__tests__',
  'packages/runtime-core/__tests__',
  'packages/runtime-test/__tests__',
  'packages/server-renderer/__tests__',
];

const EXCLUDED_FILES = new Set([
  // Explicit `@vitest-environment jsdom` files inside otherwise Node packages
  'packages/shared/__tests__/toDisplayString.spec.ts',
  'packages/shared/__tests__/looseEqual.spec.ts',
  'packages/compiler-dom/__tests__/decoderHtmlBrowser.spec.ts',
  'packages/runtime-core/__tests__/rendererAttrsFallthrough.spec.ts',
  'packages/runtime-core/__tests__/apiOptions.spec.ts',
  'packages/runtime-core/__tests__/componentProps.spec.ts',
  'packages/runtime-core/__tests__/helpers/useId.spec.ts',
  'packages/runtime-core/__tests__/helpers/withMemo.spec.ts',
  'packages/runtime-core/__tests__/components/Suspense.spec.ts',
  'packages/runtime-core/__tests__/components/Teleport.spec.ts',
  'packages/runtime-core/__tests__/hydration.spec.ts',
  // Vue's own `unit-gc` project files requiring `--expose-gc`
  'packages/runtime-core/__tests__/apiWatch.spec.ts',
  'packages/server-renderer/__tests__/ssrWatch.spec.ts',
  'packages/server-renderer/__tests__/ssrRender.spec.ts',
]);

const VUE_DEFINE = {
  __DEV__: true,
  __TEST__: true,
  __VERSION__: 'test',
  __BROWSER__: false,
  __GLOBAL__: false,
  __ESM_BUNDLER__: true,
  __ESM_BROWSER__: false,
  __CJS__: true,
  __SSR__: true,
  __FEATURE_OPTIONS_API__: true,
  __FEATURE_SUSPENSE__: true,
  __FEATURE_PROD_DEVTOOLS__: false,
  __FEATURE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  __COMPAT__: true,
};

function collectExactTestFiles() {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'e2e' || ent.name === 'node_modules') continue;
        walk(full);
      } else if (ent.isFile() && /\.spec\.ts$/.test(ent.name)) {
        const rel = path.relative(REPO_DIR, full).replace(/\\/g, '/');
        if (!EXCLUDED_FILES.has(rel)) out.push(rel);
      }
    }
  };
  for (const d of TARGET_DIRS) {
    walk(path.join(REPO_DIR, d));
  }
  return out.sort();
}

function makeEdgeConfig() {
  return {
    rootDir: REPO_DIR,
    isolates: 4,
    memoryLimitMb: 256,
    timeoutMs: 15000,
    cpuLimitMs: 15000,
    define: VUE_DEFINE,
    alias: vueAliases,
    setupFiles: ['scripts/setup-vitest.ts'],
  };
}

function runWithKernelRss(cmd, args, cwd, timeoutSec = 150) {
  const pyHelper = `
import json, resource, subprocess, sys, time
t0 = time.perf_counter()
try:
    p = subprocess.run(sys.argv[1:], cwd=${JSON.stringify(cwd)}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=${timeoutSec})
    dt_ms = (time.perf_counter() - t0) * 1000.0
    rss_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    print(json.dumps({
      "wallMs": dt_ms,
      "peakRssMb": rss_kb / 1024.0,
      "exitCode": p.returncode,
      "timedOut": False,
      "tail": (p.stdout + "\\n" + p.stderr)[-2600:]
    }))
except subprocess.TimeoutExpired as e:
    dt_ms = (time.perf_counter() - t0) * 1000.0
    rss_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    print(json.dumps({
      "wallMs": dt_ms,
      "peakRssMb": rss_kb / 1024.0,
      "exitCode": -1,
      "timedOut": True,
      "tail": ((e.stdout or "") + "\\n" + (e.stderr or ""))[-2600:]
    }))
`;
  const raw = execFileSync('python3', ['-c', pyHelper, cmd, ...args], {
    encoding: 'utf8',
    maxBuffer: 25 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

function extractVitestCounts(res) {
  if (res.timedOut) return `TIMED OUT after ${(res.wallMs / 1000).toFixed(1)}s`;
  const clean = res.tail.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = clean
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(Test Files|Tests|Duration)\s/.test(l));
  return lines.join(' | ') || `exit=${res.exitCode} ${clean.trim().slice(-180)}`;
}

function printRow(r) {
  console.log(
    `${r.name.padEnd(42)} ${(r.wallMs / 1000).toFixed(2).padStart(8)}s  ${(r.peakRssMb.toFixed(0) + ' MB').padStart(9)}  ${r.detail}`
  );
}

async function runEdgeChild(outFile) {
  const files = collectExactTestFiles();
  const runner = await createEdgeRunner(makeEdgeConfig());
  const res = await runner.run(files);
  await runner.close();
  fs.writeFileSync(
    outFile,
    JSON.stringify({
      summary: res.summary,
      telemetry: {
        bytecodeCache: res.telemetry.bytecodeCache,
        contexts: res.telemetry.contexts,
        isolates: res.telemetry.isolates,
      },
    })
  );
}

async function main() {
  if (process.argv[2] === '--run-edge-once') {
    await runEdgeChild(process.argv[3]);
    return;
  }

  const mode = process.argv[2] || 'all';
  const want = (m) => mode === 'all' || mode === m;
  const files = collectExactTestFiles();
  console.log(`Vue 3 Core Pure-Node Unit Suite: ${files.length} .spec.ts files across 8 core packages\n`);

  if (want('edge')) {
    fs.rmSync(path.join(REPO_DIR, '.edge-test-cache'), { recursive: true, force: true });

    const edgeCold = runWithKernelRss(
      process.execPath,
      [import.meta.filename, '--run-edge-once', '/tmp/vue-cold.json'],
      REPO_DIR
    );
    const coldData = JSON.parse(fs.readFileSync('/tmp/vue-cold.json', 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + Cold Cache)',
      wallMs: edgeCold.wallMs,
      peakRssMb: edgeCold.peakRssMb,
      detail: `files=${coldData.summary.passedFiles}/${coldData.summary.totalFiles} tests=${coldData.summary.passedTests}/${coldData.summary.totalTests} skip=${coldData.summary.skippedTests} (cache=${coldData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${coldData.telemetry.contexts.p50BootUs}µs)`,
    });

    const edgeWarm = runWithKernelRss(
      process.execPath,
      [import.meta.filename, '--run-edge-once', '/tmp/vue-warm.json'],
      REPO_DIR
    );
    const warmData = JSON.parse(fs.readFileSync('/tmp/vue-warm.json', 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + L2 Disk Cache)',
      wallMs: edgeWarm.wallMs,
      peakRssMb: edgeWarm.peakRssMb,
      detail: `files=${warmData.summary.passedFiles}/${warmData.summary.totalFiles} tests=${warmData.summary.passedTests}/${warmData.summary.totalTests} skip=${warmData.summary.skippedTests} (cache=${warmData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${warmData.telemetry.contexts.p50BootUs}µs)`,
    });

    const runner = await createEdgeRunner(makeEdgeConfig());
    await runner.run(files);
    const tHot0 = performance.now();
    const hotData = await runner.run(files);
    const hotWallMs = performance.now() - tHot0;
    const hotRssMb = process.memoryUsage().rss / (1024 * 1024);
    await runner.close();
    printRow({
      name: 'edge-test (Warm Isolates / Watch Mode)',
      wallMs: hotWallMs,
      peakRssMb: hotRssMb,
      detail: `files=${hotData.summary.passedFiles}/${hotData.summary.totalFiles} tests=${hotData.summary.passedTests}/${hotData.summary.totalTests} skip=${hotData.summary.skippedTests} (cache=${hotData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${hotData.telemetry.contexts.p50BootUs}µs)`,
    });
  }

  if (want('vitest-noiso')) {
    const res = runWithKernelRss(
      VITEST_BIN,
      ['run', '--project=unit', '--no-isolate', '--maxWorkers=4', ...files],
      REPO_DIR
    );
    printRow({
      name: 'Vitest (no-isolate — ZERO isolation)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-threads')) {
    const res = runWithKernelRss(
      VITEST_BIN,
      ['run', '--project=unit', '--pool=threads', '--isolate', '--maxWorkers=4', ...files],
      REPO_DIR
    );
    printRow({
      name: 'Vitest (pool=threads, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-forks')) {
    const res = runWithKernelRss(
      VITEST_BIN,
      ['run', '--project=unit', '--pool=forks', '--isolate', '--maxWorkers=4', ...files],
      REPO_DIR
    );
    printRow({
      name: 'Vitest (pool=forks, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-vm')) {
    const res = runWithKernelRss(
      VITEST_BIN,
      ['run', '--project=unit', '--pool=vmThreads', '--isolate', '--maxWorkers=4', ...files],
      REPO_DIR
    );
    printRow({
      name: 'Vitest (pool=vmThreads, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
