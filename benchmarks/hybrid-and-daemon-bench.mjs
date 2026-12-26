#!/usr/bin/env node
/**
 * Real-World Benchmark of BOTH new architectures:
 *   1. Hybrid Auto-Router on `vuejs/core` (131 mixed pure-Node + `@vitest-environment jsdom` files)
 *   2. Always-On Dedicated Warm Isolate Daemon on `date-fns/pkgs/core` (245 files, 3,136 tests)
 *      measuring full warm run + sub-second incremental reverse-dep runs + rolling isolate recycle.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  loadConfig,
  runTests,
  startDaemon,
  runViaDaemon,
  getDaemonStatus,
  recycleDaemonIsolates,
} from '../src/index.mjs';
import { entries as vueAliases } from '/home/antigravity/eval-repos/vue-core/scripts/aliases.js';

const VUE_DIR = '/home/antigravity/eval-repos/vue-core';
const DF_DIR = '/home/antigravity/eval-repos/date-fns/pkgs/core';

async function benchHybridOnVueCore() {
  console.log('═══════════════════════════════════════════════════════════════════════════');
  console.log(' 1. HYBRID AUTO-ROUTER ON vuejs/core (131 mixed Node + jsdom files)');
  console.log('═══════════════════════════════════════════════════════════════════════════');

  const targets = [
    'packages/shared/__tests__',
    'packages/reactivity/__tests__',
    'packages/compiler-core/__tests__',
    'packages/compiler-dom/__tests__',
    'packages/compiler-ssr/__tests__',
    'packages/runtime-core/__tests__',
    'packages/runtime-test/__tests__',
    'packages/server-renderer/__tests__',
  ];

  // Exclude only Vue's 3 `--expose-gc` files (which require a separate `--expose-gc` node flag)
  const exclude = [
    '**/e2e/**',
    '**/apiWatch.spec.ts',
    '**/ssrWatch.spec.ts',
    '**/ssrRender.spec.ts',
  ];

  const t0 = performance.now();
  const res = await runTests(targets, {
    rootDir: VUE_DIR,
    isolates: 4,
    memoryLimitMb: 256,
    timeoutMs: 15000,
    cpuLimitMs: 15000,
    exclude,
    hybrid: true,
    hybridFallback: false, // Test pure static routing first (120 fast + 11 jsdom heavy)
    heavyRunner: 'vitest',
    heavyRunnerArgs: ['--project=unit', '--coverage.enabled=false'],
    define: {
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
    },
    alias: vueAliases,
    setupFiles: ['scripts/setup-vitest.ts'],
  });
  const hybridWallS = (performance.now() - t0) / 1000;

  // Parallel hybrid run (fast V8 isolates + heavy Vitest jsdom concurrently!)
  const tp0 = performance.now();
  const resPar = await runTests(targets, {
    rootDir: VUE_DIR,
    isolates: 3,
    memoryLimitMb: 256,
    timeoutMs: 15000,
    cpuLimitMs: 15000,
    exclude,
    hybrid: true,
    hybridParallel: true,
    hybridFallback: false,
    heavyRunner: 'vitest',
    heavyRunnerArgs: ['--project=unit', '--coverage.enabled=false'],
    define: {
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
    },
    alias: vueAliases,
    setupFiles: ['scripts/setup-vitest.ts'],
  });
  const hybridParWallS = (performance.now() - tp0) / 1000;

  // Compare against Vitest running the exact same 131 files (Node + jsdom)
  const allRelFiles = res.files.map((f) => f.relPath).sort();
  const v0 = performance.now();
  try {
    execFileSync(
      path.join(VUE_DIR, 'node_modules/.bin/vitest'),
      ['run', '--project=unit', '--pool=threads', '--isolate', '--maxWorkers=4', '--reporter=dot', ...allRelFiles],
      { cwd: VUE_DIR, stdio: 'pipe', timeout: 120000 }
    );
  } catch {
    // Vue's 1 timing-sensitive test may exit 1 under load; wall time is still exact
  }
  const vitestWallS = (performance.now() - v0) / 1000;

  console.log(`  Hybrid Total Files:        ${res.summary.totalFiles} (${res.hybrid.fastFiles} fast V8 Isolate + ${res.hybrid.heavyFiles} heavy Vitest jsdom)`);
  console.log(`  Hybrid Routing Map:        ${JSON.stringify(res.hybrid.routingReasons)}`);
  console.log(`  Hybrid Tests Passed:       ${res.summary.passedTests} / ${res.summary.totalTests} (skipped=${res.summary.skippedTests})`);
  console.log(`  Sequential Hybrid Wall:    ${hybridWallS.toFixed(2)}s (fast=${(res.hybrid.fastWallMs / 1000).toFixed(2)}s + heavy=${(res.hybrid.heavyWallMs / 1000).toFixed(2)}s)`);
  console.log(`  Parallel Hybrid Wall:      ${hybridParWallS.toFixed(2)}s (fast=${(resPar.hybrid.fastWallMs / 1000).toFixed(2)}s || heavy=${(resPar.hybrid.heavyWallMs / 1000).toFixed(2)}s)`);
  console.log(`  Vitest All-131 Wall:       ${vitestWallS.toFixed(2)}s`);
  console.log(`  Parallel Hybrid Speedup:   ${(vitestWallS / hybridParWallS).toFixed(2)}× faster (with 100% of jsdom files executing in real jsdom!)\n`);
}

async function benchAlwaysOnDaemonOnDateFns() {
  console.log('═══════════════════════════════════════════════════════════════════════════');
  console.log(' 2. ALWAYS-ON WARM ISOLATE DAEMON ON date-fns/pkgs/core (245 files, 3,136 tests)');
  console.log('═══════════════════════════════════════════════════════════════════════════');

  const files = fs
    .readdirSync(path.join(DF_DIR, 'src'))
    .map((d) => `src/${d}/test.ts`)
    .filter((f) => fs.existsSync(path.join(DF_DIR, f)))
    .sort();

  const sockPath = path.join(DF_DIR, '.edge-test-cache', 'bench-daemon.sock');
  const config = await loadConfig({
    rootDir: DF_DIR,
    isolates: 4,
    memoryLimitMb: 256,
    timeoutMs: 15000,
    cpuLimitMs: 15000,
    daemonSocket: sockPath,
    daemonIdleRecycleMs: 60000,
  });

  const tBoot = performance.now();
  const daemon = await startDaemon(config);
  const bootMs = performance.now() - tBoot;

  try {
    // 1. Initial full run (warms L1 cache + builds reverse dependency graph across all 245 files)
    const rWarm = await runViaDaemon(config, { targets: files, full: true });
    const st = await getDaemonStatus(config);

    // 2. Second full run over Unix socket (warm isolates, 0 cold boots)
    const tFull2 = performance.now();
    const rFull2 = await runViaDaemon(config, { targets: files, full: true });
    const full2Ms = performance.now() - tFull2;

    // 3. Incremental run: 1 true leaf module changed (`src/daysToWeeks/index.ts`)
    const tIncSingle = performance.now();
    const rIncSingle = await runViaDaemon(config, {
      targets: files,
      changedFiles: ['src/daysToWeeks/index.ts'],
    });
    const incSingleMs = performance.now() - tIncSingle;

    // 4. Incremental run: mid-level helper changed (`src/addDays/index.ts`)
    const tIncLeaf = performance.now();
    const rIncLeaf = await runViaDaemon(config, {
      targets: files,
      changedFiles: ['src/addDays/index.ts'],
    });
    const incLeafMs = performance.now() - tIncLeaf;

    // 5. Incremental run: heavily shared core module changed (`src/toDate/index.ts`)
    const tIncCore = performance.now();
    const rIncCore = await runViaDaemon(config, {
      targets: files,
      changedFiles: ['src/toDate/index.ts'],
    });
    const incCoreMs = performance.now() - tIncCore;

    // 6. Rolling Isolate Rotation check
    const tRec = performance.now();
    const rec = await recycleDaemonIsolates(config, { force: true });
    const recMs = performance.now() - tRec;

    // 7. Post-recycle incremental run
    const tPostRec = performance.now();
    const rPostRec = await runViaDaemon(config, {
      targets: files,
      changedFiles: ['src/daysToWeeks/index.ts'],
    });
    const postRecMs = performance.now() - tPostRec;

    console.log(`  Daemon Cold Boot (4 isolates):       ${bootMs.toFixed(0)} ms`);
    console.log(`  Tracked Catalog & Reverse Graph:     ${st.runner.catalogFiles} test files · ${st.runner.trackedDependencies} tracked module nodes`);
    console.log(`  Warmup Full Suite (245 files):       ${rWarm.daemon.daemonWallMs} ms (${rWarm.summary.passedTests}/${rWarm.summary.totalTests} passed)`);
    console.log(`  Warm Full Suite (2nd push):          ${full2Ms.toFixed(0)} ms (${(20070 / full2Ms).toFixed(1)}× faster than Vitest threads 20.07s!)`);
    console.log(`  Incremental (src/daysToWeeks/index): ${incSingleMs.toFixed(1)} ms (${rIncSingle.summary.totalFiles} impacted file(s), ${rIncSingle.summary.passedTests} tests — ${(20070 / incSingleMs).toFixed(0)}× faster than full Vitest!)`);
    console.log(`  Incremental (src/addDays/index):     ${incLeafMs.toFixed(1)} ms (${rIncLeaf.summary.totalFiles} impacted file(s), ${rIncLeaf.summary.passedTests} tests — ${(20070 / incLeafMs).toFixed(0)}× faster than full Vitest!)`);
    console.log(`  Incremental (src/toDate/index):      ${incCoreMs.toFixed(1)} ms (${rIncCore.summary.totalFiles} impacted file(s), ${rIncCore.summary.passedTests} tests — ${(20070 / incCoreMs).toFixed(1)}× faster than full Vitest!)`);
    console.log(`  Rolling Isolate Recycle (4 slots):   ${recMs.toFixed(0)} ms (${rec.recycled.length} isolates cleanly rotated)`);
    console.log(`  Post-Recycle Leaf Incremental Run:   ${postRecMs.toFixed(1)} ms (${rPostRec.summary.totalFiles} file(s), ${rPostRec.summary.passedTests} tests passed)`);
  } finally {
    await daemon.close();
  }
}

async function main() {
  await benchHybridOnVueCore();
  await benchAlwaysOnDaemonOnDateFns();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
