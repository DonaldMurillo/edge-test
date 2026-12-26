import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner, runTests, startDaemon, runViaDaemon, loadConfig } from '../src/index.mjs';

const REPO = '/home/antigravity/eval-repos/react-edge-bench';
const SUITE_DIR = path.join(REPO, 'src', 'suite');
const FILE_COUNT = Number(process.env.BENCH_REACT_FILES || 50);

function generateSuite() {
  fs.rmSync(SUITE_DIR, { recursive: true, force: true });
  fs.mkdirSync(SUITE_DIR, { recursive: true });

  // Vitest config for apples-to-apples happy-dom comparison
  fs.writeFileSync(
    path.join(REPO, 'vitest.config.mjs'),
    `export default {
  test: {
    environment: 'happy-dom',
    globals: false,
    include: ['src/suite/**/*.test.tsx'],
  },
};\n`
  );

  for (let i = 1; i <= FILE_COUNT; i += 1) {
    const pad = String(i).padStart(2, '0');
    fs.writeFileSync(
      path.join(SUITE_DIR, `checkout-${pad}.test.tsx`),
      `// @vitest-environment happy-dom
import React from 'react';
import { describe, test, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { CheckoutWidget } from '../CheckoutWidget';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals?.();
});

function installMockApi({ failFirstCheckout = false } = {}) {
  let checkoutAttempts = 0;
  const mockFetch = vi.fn(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/api/carts/')) {
      return new Response(
        JSON.stringify({
          id: 'cart_${pad}',
          items: [
            { id: 'a', name: 'Widget ${pad}', priceCents: ${1000 + i * 100} },
            { id: 'b', name: 'Addon ${pad}', priceCents: 500 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.includes('/api/checkout')) {
      checkoutAttempts += 1;
      if (failFirstCheckout && checkoutAttempts === 1) {
        return new Response(JSON.stringify({ error: 'Upstream 503' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      const body = init?.body ? JSON.parse(init.body) : {};
      return new Response(
        JSON.stringify({ orderId: \`ord_${pad}_\${body.coupon || 'none'}\` }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

describe('Checkout Suite ${pad}', () => {
  test('renders loading state then cart items and total', async () => {
    const mockFetch = installMockApi();
    render(<CheckoutWidget cartId="cart_${pad}" />);
    expect(screen.getByRole('status').textContent).toContain('Loading cart');
    const total = await screen.findByTestId('total');
    expect(total.textContent).toContain('$${((1500 + i * 100) / 100).toFixed(2)}');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('submits coupon and confirms order', async () => {
    const mockFetch = installMockApi();
    render(<CheckoutWidget cartId="cart_${pad}" />);
    await screen.findByTestId('total');
    fireEvent.change(screen.getByLabelText('Coupon'), { target: { value: 'PROMO${pad}' } });
    fireEvent.click(screen.getByRole('button', { name: 'Place Order' }));
    const conf = await screen.findByTestId('order-id');
    expect(conf.textContent).toContain('ord_${pad}_PROMO${pad}');
    expect(localStorage.getItem('lastOrderId')).toBe('ord_${pad}_PROMO${pad}');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test('recovers cleanly from a 503 checkout error on retry', async () => {
    const mockFetch = installMockApi({ failFirstCheckout: true });
    render(<CheckoutWidget cartId="cart_${pad}" />);
    await screen.findByTestId('total');
    fireEvent.click(screen.getByRole('button', { name: 'Place Order' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Upstream 503');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const conf = await screen.findByTestId('order-id');
    expect(conf.textContent).toContain('ord_${pad}_none');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  test('starts with clean DOM and empty localStorage isolation', async () => {
    installMockApi();
    expect(localStorage.getItem('lastOrderId')).toBeNull();
    expect(document.body.innerHTML).toBe('');
    render(<CheckoutWidget cartId="cart_${pad}" />);
    expect(await screen.findByText(/Widget ${pad}/)).toBeTruthy();
  });
});
`
    );
  }
}

function measureCmd(label, cmd, args) {
  const t0 = performance.now();
  try {
    execFileSync(cmd, args, { cwd: REPO, stdio: 'pipe', encoding: 'utf8' });
    const ms = performance.now() - t0;
    console.log(`  [ok] ${label}: ${(ms / 1000).toFixed(2)}s`);
    return ms;
  } catch (err) {
    const ms = performance.now() - t0;
    console.log(`  [FAIL] ${label}: ${(ms / 1000).toFixed(2)}s -> ${(err.stderr || err.stdout || err.message).slice(-300)}`);
    return ms;
  }
}

async function main() {
  console.log(`\nGenerating ${FILE_COUNT} React 19 + Testing Library + Mocked API test files (${FILE_COUNT * 4} tests)...`);
  generateSuite();

  const cacheDir = path.join(REPO, '.edge-test-cache');
  fs.rmSync(cacheDir, { recursive: true, force: true });

  console.log('\n=== 1. edge-test (Cold Pool + Cold Cache, happy-dom, 4 isolates) ===');
  const tCold0 = performance.now();
  const coldRes = await runTests(['src/suite'], {
    rootDir: REPO,
    isolates: 4,
    environment: 'happy-dom',
    transpiler: 'auto',
    memoryLimitMb: 256,
    timeoutMs: 15000,
    fileTimeoutMs: 30000,
  });
  const coldMs = performance.now() - tCold0;
  console.log(
    `  Cold: ${(coldMs / 1000).toFixed(2)}s | ${coldRes.summary.passedFiles}/${coldRes.summary.totalFiles} files | ${coldRes.summary.passedTests}/${coldRes.summary.totalTests} tests | cache=${coldRes.telemetry.bytecodeCache.hitRatePct}% | peakHeap=${coldRes.telemetry.memoryAndGc.peakHeapMb}MB`
  );

  console.log('\n=== 2. edge-test (Cold Pool + L2 Disk Cache, happy-dom, 4 isolates) ===');
  const tL20 = performance.now();
  const l2Res = await runTests(['src/suite'], {
    rootDir: REPO,
    isolates: 4,
    environment: 'happy-dom',
    transpiler: 'auto',
    memoryLimitMb: 256,
    timeoutMs: 15000,
    fileTimeoutMs: 30000,
  });
  const l2Ms = performance.now() - tL20;
  console.log(
    `  L2 Disk: ${(l2Ms / 1000).toFixed(2)}s | ${l2Res.summary.passedFiles}/${l2Res.summary.totalFiles} files | ${l2Res.summary.passedTests}/${l2Res.summary.totalTests} tests | cache=${l2Res.telemetry.bytecodeCache.hitRatePct}% | realm p50=${(l2Res.telemetry.contexts.p50BootUs / 1000).toFixed(2)}ms`
  );

  console.log('\n=== 3. edge-test (Always-On Warm Daemon: Full Suite + 1-File Incremental) ===');
  const daemonCfg = await loadConfig({
    rootDir: REPO,
    isolates: 4,
    environment: 'happy-dom',
    transpiler: 'auto',
    memoryLimitMb: 256,
    daemonSocket: path.join(cacheDir, 'bench-react.sock'),
  });
  const daemon = await startDaemon(daemonCfg);
  try {
    // Warmup pass
    await runViaDaemon(daemonCfg, { targets: ['src/suite'], full: true });
    // Warm full suite pass
    const tWarm0 = performance.now();
    const warmRes = await runViaDaemon(daemonCfg, { targets: ['src/suite'], full: true });
    const warmMs = performance.now() - tWarm0;
    console.log(
      `  Warm Daemon Full (${FILE_COUNT} files): ${(warmMs / 1000).toFixed(2)}s | ${warmRes.summary.passedTests}/${warmRes.summary.totalTests} tests | cache=${warmRes.telemetry.bytecodeCache.hitRatePct}%`
    );

    // 1-file incremental React component test run
    const tInc0 = performance.now();
    const incRes = await runViaDaemon(daemonCfg, {
      targets: ['src/suite'],
      changedFiles: ['src/suite/checkout-01.test.tsx'],
    });
    const incMs = performance.now() - tInc0;
    console.log(
      `  Warm Daemon 1-File Incremental: ${incMs.toFixed(1)}ms | ${incRes.summary.passedFiles} file (${incRes.summary.passedTests} tests)`
    );
  } finally {
    await daemon.close();
  }

  console.log('\n=== 4. edge-test Hybrid Auto-Router (--hybrid --transpiler=auto, auto-promoting React happy-dom to fast lane) ===');
  const tHyb0 = performance.now();
  const hybRes = await runTests(['src/suite'], {
    rootDir: REPO,
    isolates: 4,
    hybrid: true,
    transpiler: 'auto',
    memoryLimitMb: 256,
  });
  const hybMs = performance.now() - tHyb0;
  console.log(
    `  Hybrid Auto-Router: ${(hybMs / 1000).toFixed(2)}s | fast=${hybRes.hybrid.fastFiles} heavy=${hybRes.hybrid.heavyFiles} reasons=${JSON.stringify(hybRes.hybrid.routingReasons)} | ${hybRes.summary.passedTests}/${hybRes.summary.totalTests} tests`
  );

  console.log('\n=== 5. Vitest Baselines (same 50 React .test.tsx files, happy-dom, --maxWorkers=4) ===');
  const vitestBin = path.join(REPO, 'node_modules', '.bin', 'vitest');
  const vtThreads = measureCmd('Vitest threads --isolate', vitestBin, [
    'run',
    '--pool=threads',
    '--maxWorkers=4',
    'src/suite',
  ]);
  const vtForks = measureCmd('Vitest forks --isolate', vitestBin, [
    'run',
    '--pool=forks',
    '--maxWorkers=4',
    'src/suite',
  ]);
  const vtVmThreads = measureCmd('Vitest vmThreads --isolate', vitestBin, [
    'run',
    '--pool=vmThreads',
    '--maxWorkers=4',
    'src/suite',
  ]);
  const vtNoIso = measureCmd('Vitest --no-isolate', vitestBin, [
    'run',
    '--pool=threads',
    '--no-isolate',
    '--maxWorkers=4',
    'src/suite',
  ]);

  console.log('\n=== Summary Speedups vs Vitest threads --isolate ===');
  console.log(`  edge-test Cold:    ${(vtThreads / coldMs).toFixed(2)}x`);
  console.log(`  edge-test L2 Disk: ${(vtThreads / l2Ms).toFixed(2)}x`);
  console.log(`  edge-test Hybrid:  ${(vtThreads / hybMs).toFixed(2)}x`);
  console.log(`  Vitest forks:      ${(vtThreads / vtForks).toFixed(2)}x`);
  console.log(`  Vitest vmThreads:  ${(vtThreads / vtVmThreads).toFixed(2)}x`);
  console.log(`  Vitest no-isolate: ${(vtThreads / vtNoIso).toFixed(2)}x`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
