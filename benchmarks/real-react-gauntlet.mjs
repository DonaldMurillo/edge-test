import { runTests } from '../src/index.mjs';

const BASE = '/home/antigravity/eval-repos/react-gauntlet';

const SUITES = [
  {
    name: 'react-hook-form (176 files · Jest baseline 23.36s)',
    nativeSec: 23.36,
    nativeRunner: 'Jest (jsdom)',
    rootDir: `${BASE}/react-hook-form`,
    targets: ['src/__tests__'],
    transpiler: 'esbuild',
    environment: 'jsdom',
    alias: {
      'react-hook-form': `${BASE}/react-hook-form/src/index.ts`,
    },
    setupFiles: ['scripts/jest/setup.ts'],
  },
  {
    name: 'vercel/swr (non-e2e · Jest baseline 12.98s)',
    nativeSec: 12.98,
    nativeRunner: 'Jest (jsdom)',
    rootDir: `${BASE}/swr`,
    targets: ['test'],
    exclude: ['**/e2e/**', '**/node_modules/**', '**/.edge-test-cache/**'],
    transpiler: 'auto',
    environment: 'jsdom',
    alias: {
      swr: `${BASE}/swr/src/index/index.ts`,
      'swr/infinite': `${BASE}/swr/src/infinite/index.ts`,
      'swr/immutable': `${BASE}/swr/src/immutable/index.ts`,
      'swr/subscription': `${BASE}/swr/src/subscription/index.ts`,
      'swr/mutation': `${BASE}/swr/src/mutation/index.ts`,
      'swr/_internal': `${BASE}/swr/src/_internal/index.ts`,
    },
    setupFiles: ['test/jest-setup.ts'],
  },
  {
    name: 'TanStack/query-core (22 files · Vitest baseline 10.57s)',
    nativeSec: 10.57,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/query/packages/query-core`,
    targets: ['src/__tests__'],
    transpiler: 'auto',
    environment: 'jsdom',
    alias: {
      '@tanstack/query-test-utils': `${BASE}/query/packages/query-test-utils/src/index.ts`,
    },
  },
  {
    name: 'TanStack/react-query (25 files · Vitest baseline 25.72s)',
    nativeSec: 25.72,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/query/packages/react-query`,
    targets: ['src/__tests__'],
    transpiler: 'auto',
    environment: 'jsdom',
    alias: {
      '@tanstack/query-core': `${BASE}/query/packages/query-core/src/index.ts`,
      '@tanstack/query-test-utils': `${BASE}/query/packages/query-test-utils/src/index.ts`,
    },
    setupFiles: ['test-setup.ts'],
  },
  {
    name: 'pmndrs/jotai (43 files · Vitest baseline 29.45s)',
    nativeSec: 29.45,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/jotai`,
    targets: ['tests'],
    transpiler: 'auto',
    environment: 'jsdom',
    alias: {
      jotai: `${BASE}/jotai/src/index.ts`,
      'jotai/vanilla': `${BASE}/jotai/src/vanilla.ts`,
      'jotai/react': `${BASE}/jotai/src/react.ts`,
      'jotai/utils': `${BASE}/jotai/src/utils.ts`,
      'jotai/babel': `${BASE}/jotai/src/babel.ts`,
      'jotai/vanilla/utils': `${BASE}/jotai/src/vanilla/utils.ts`,
      'jotai/react/utils': `${BASE}/jotai/src/react/utils.ts`,
      'jotai/vanilla/internals': `${BASE}/jotai/src/vanilla/internals.ts`,
    },
    setupFiles: ['tests/setup.ts'],
  },
  {
    name: 'reduxjs/redux-toolkit (82 files · Vitest baseline 50.92s)',
    nativeSec: 50.92,
    nativeRunner: 'Vitest (jsdom)',
    rootDir: `${BASE}/redux-toolkit/packages/toolkit`,
    targets: ['src'],
    exclude: ['**/node_modules/**', '**/.edge-test-cache/**', '**/*.test-d.ts'],
    transpiler: 'esbuild',
    environment: 'jsdom',
    network: 'allow',
    alias: {
      '@reduxjs/toolkit': `${BASE}/redux-toolkit/packages/toolkit/src/index.ts`,
      '@reduxjs/toolkit/query': `${BASE}/redux-toolkit/packages/toolkit/src/query/index.ts`,
      '@reduxjs/toolkit/query/react': `${BASE}/redux-toolkit/packages/toolkit/src/query/react/index.ts`,
      '@internal': `${BASE}/redux-toolkit/packages/toolkit/src/index.ts`,
    },
    setupFiles: ['vitest.setup.ts'],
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

  // Run 1 (populates L2 bytecode cache) + Run 2 (warm L2 disk cache)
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
