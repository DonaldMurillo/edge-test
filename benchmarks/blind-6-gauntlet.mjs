import { runTests, formatLcovReport } from '../src/index.mjs';

const BASE = '/home/antigravity/eval-repos/blind-gauntlet-6';

const SUITES = [
  {
    name: 'pmndrs/zustand (14 files · Vitest baseline 9.76s)',
    nativeSec: 9.76,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/zustand`,
    targets: ['tests'],
    transpiler: 'auto',
    environment: 'jsdom',
    coverage: true,
    alias: {
      zustand: `${BASE}/zustand/src/index.ts`,
      'zustand/vanilla': `${BASE}/zustand/src/vanilla.ts`,
      'zustand/react': `${BASE}/zustand/src/react.ts`,
      'zustand/react/shallow': `${BASE}/zustand/src/react/shallow.ts`,
      'zustand/shallow': `${BASE}/zustand/src/shallow.ts`,
      'zustand/traditional': `${BASE}/zustand/src/traditional.ts`,
      'zustand/middleware': `${BASE}/zustand/src/middleware.ts`,
      'zustand/middleware/immer': `${BASE}/zustand/src/middleware/immer.ts`,
      'zustand/context': `${BASE}/zustand/src/context.ts`,
    },
    setupFiles: ['tests/setup.ts'],
  },
  {
    name: 'pmndrs/valtio (49 files · Vitest baseline 33.91s)',
    nativeSec: 33.91,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/valtio`,
    targets: ['tests'],
    transpiler: 'auto',
    environment: 'jsdom',
    alias: {
      valtio: `${BASE}/valtio/src/index.ts`,
      'valtio/vanilla': `${BASE}/valtio/src/vanilla.ts`,
      'valtio/react': `${BASE}/valtio/src/react.ts`,
      'valtio/utils': `${BASE}/valtio/src/utils.ts`,
      'valtio/vanilla/utils': `${BASE}/valtio/src/vanilla/utils.ts`,
      'valtio/react/utils': `${BASE}/valtio/src/react/utils.ts`,
    },
    setupFiles: ['tests/setup.ts'],
  },
  {
    name: 'juliencrn/usehooks-ts (29 files · Vitest baseline 16.60s)',
    nativeSec: 16.6,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/usehooks-ts/packages/usehooks-ts`,
    targets: ['src'],
    transpiler: 'auto',
    environment: 'jsdom',
    setupFiles: ['tests/setup.ts'],
  },
  {
    name: 'TanStack/form-core (12 files · Vitest+cov baseline 8.18s)',
    nativeSec: 8.18,
    nativeRunner: 'Vitest (+cov)',
    rootDir: `${BASE}/form/packages/form-core`,
    targets: ['tests'],
    exclude: ['**/*.test-d.*'],
    transpiler: 'esbuild',
    environment: 'node',
    coverage: true,
  },
  {
    name: 'TanStack/table-core (85 files · Vitest baseline 43.55s)',
    nativeSec: 43.55,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/table/packages/table-core`,
    targets: ['tests'],
    exclude: ['**/*.test-d.*'],
    transpiler: 'auto',
    environment: 'jsdom',
  },
  {
    name: 'downshift-js/downshift (87 files · Jest baseline 22.56s)',
    nativeSec: 22.56,
    nativeRunner: 'Jest (jsdom)',
    rootDir: `${BASE}/downshift`,
    targets: ['src'],
    exclude: ['**/node_modules/**', '**/*.d.ts', '**/__tests__/utils/**'],
    transpiler: 'auto',
    environment: 'jsdom',
    setupFiles: ['test/setup.ts'],
  },
];

async function runOne(s) {
  const opts = {
    rootDir: s.rootDir,
    isolates: 4,
    environment: s.environment,
    transpiler: s.transpiler,
    network: s.network || 'deny',
    alias: s.alias || {},
    setupFiles: s.setupFiles || [],
    ...(s.exclude ? { exclude: s.exclude } : {}),
    memoryLimitMb: 256,
    timeoutMs: 4000,
    cpuLimitMs: 15000,
    fileTimeoutMs: 20000,
  };

  // Run 1 (Cold L2 populate) + Run 2 (Warm L2 disk cache)
  const t1 = performance.now();
  const res1 = await runTests(s.targets, opts);
  const sec1 = (performance.now() - t1) / 1000;

  const t2 = performance.now();
  const res2 = await runTests(s.targets, opts);
  const sec2 = (performance.now() - t2) / 1000;

  const errCounts = new Map();
  for (const f of res2.files) {
    if (f.fileError) {
      const k = 'FILE: ' + String(f.fileError.message || '').split('\n')[0].slice(0, 95);
      errCounts.set(k, (errCounts.get(k) || 0) + 1);
    }
    for (const t of f.tests || []) {
      if (t.status === 'failed') {
        const k = 'TEST: ' + String(t.error?.message || '').split('\n')[0].slice(0, 95);
        errCounts.set(k, (errCounts.get(k) || 0) + 1);
      }
    }
  }
  const topErrs = Array.from(errCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4);

  const nonSkipped = res2.summary.totalTests - res2.summary.skippedTests - res2.summary.todoTests;
  const pct = nonSkipped > 0 ? ((res2.summary.passedTests / nonSkipped) * 100).toFixed(1) : '0.0';
  const speedup = (s.nativeSec / sec2).toFixed(2);
  console.log(`\n=== ${s.name} ===`);
  console.log(
    `  edge-test: cold=${sec1.toFixed(2)}s | L2=${sec2.toFixed(2)}s (${speedup}x vs ${s.nativeRunner} ${s.nativeSec}s)`
  );
  console.log(
    `  Parity:    ${res2.summary.passedFiles}/${res2.summary.totalFiles} files | ${res2.summary.passedTests}/${nonSkipped} non-skipped tests (${pct}%) | cache=${res2.telemetry.bytecodeCache.hitRatePct}% | peakHeap=${res2.telemetry.memoryAndGc.peakHeapMb}MB`
  );
  for (const [msg, cnt] of topErrs) {
    console.log(`    (${cnt}x) ${msg}`);
  }

  if (s.coverage) {
    const tc = performance.now();
    const resCov = await runTests(s.targets, { ...opts, coverage: true });
    const secCov = (performance.now() - tc) / 1000;
    const sum = resCov.coverage?.summary;
    const lcovBytes = formatLcovReport(resCov.coverage).length;
    console.log(
      `  V8 Cov:    ${secCov.toFixed(2)}s | files=${sum?.files || 0} | lines=${sum?.lines?.pct}% | funcs=${sum?.functions?.pct}% | branches=${sum?.branches?.pct}% | lcov=${lcovBytes}B`
    );
  }
}

const filterArg = process.argv[2] ? new RegExp(process.argv[2], 'i') : null;
for (const s of SUITES) {
  if (filterArg && !filterArg.test(s.name)) continue;
  try {
    await runOne(s);
  } catch (err) {
    console.log(`\n=== ${s.name} === CRASHED:`, err.message);
  }
}
process.exit(0);
