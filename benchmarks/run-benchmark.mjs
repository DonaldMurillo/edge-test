#!/usr/bin/env node
/**
 * Head-to-Head Benchmark: Cloudflare Edge V8 Isolate Architecture (`edge-test`)
 * vs Traditional Node.js Test Runner Isolation Architectures:
 *
 *   1. edge-test (Warm V8 Isolate Pool + Sub-ms Context Realms, Cold Cache)
 *   2. edge-test (Warm V8 Isolate Pool + L2 Disk Bytecode Cache)
 *   3. edge-test (Persistent Watch-Mode Warm V8 Isolates + L1 Bytecode Cache)
 *   4. node --test (Node.js built-in child_process isolation)
 *   5. Cold worker_threads per test file (1 fresh v8::Isolate per file)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { runTests, createEdgeRunner } from '../src/index.mjs';

const FILE_COUNT = Number(process.env.BENCH_FILES || 60);
const TESTS_PER_FILE = Number(process.env.BENCH_TESTS_PER_FILE || 5);
const CONCURRENCY = Math.max(1, Math.min(os.availableParallelism ? os.availableParallelism() : os.cpus().length, 8));

function generateSuite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-test-bench-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bench-suite', type: 'module' }));

  // Realistic shared utility module imported by every test file (benefits heavily from V8 bytecode caching)
  fs.writeFileSync(
    path.join(dir, 'shared-lib.mjs'),
    `
export const registry = new Map();

export function hashString(input) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export function createOrderProcessor(taxRate = 0.08) {
  let processed = 0;
  return {
    process(items) {
      processed += 1;
      const subtotal = items.reduce((s, it) => s + it.price * it.qty, 0);
      const tax = Number((subtotal * taxRate).toFixed(2));
      return { id: processed, subtotal, tax, total: Number((subtotal + tax).toFixed(2)) };
    },
    count: () => processed,
  };
}
`
  );

  // Generate FILE_COUNT identical-semantics test files compatible with BOTH `node:test` and `edge-test`!
  const filePaths = [];
  for (let i = 0; i < FILE_COUNT; i += 1) {
    const file = path.join(dir, `suite-${String(i).padStart(3, '0')}.test.mjs`);
    const lines = [
      `import { describe, it } from 'node:test';`,
      `import assert from 'node:assert/strict';`,
      `import { registry, hashString, createOrderProcessor } from './shared-lib.mjs';`,
      ``,
      `// Mutate global & module state to confirm real isolation across files`,
      `globalThis.__BENCH_TAG__ = 'suite-${i}';`,
      `registry.set('owner', ${i});`,
      ``,
      `describe('Bench Suite ${i}', () => {`,
    ];
    for (let t = 0; t < TESTS_PER_FILE; t += 1) {
      lines.push(`  it('computes order & verifies isolation #${t}', async () => {`);
      lines.push(`    assert.equal(globalThis.__BENCH_TAG__, 'suite-${i}');`);
      lines.push(`    assert.equal(registry.get('owner'), ${i});`);
      lines.push(`    const proc = createOrderProcessor(0.1);`);
      lines.push(`    const res = proc.process([{ price: ${10 + t}, qty: 2 }, { price: 5, qty: 3 }]);`);
      lines.push(`    assert.equal(res.subtotal, ${(10 + t) * 2 + 15});`);
      lines.push(`    assert.equal(typeof hashString('suite-${i}-test-${t}'), 'string');`);
      lines.push(`    await Promise.resolve();`);
      lines.push(`  });`);
    }
    lines.push(`});`);
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    filePaths.push(file);
  }

  return { dir, filePaths };
}

async function benchColdWorkerPerFile(filePaths, concurrency) {
  const start = performance.now();
  let idx = 0;
  const runOne = (file) =>
    new Promise((resolve, reject) => {
      const w = new Worker(
        `
        const { workerData, parentPort } = require('node:worker_threads');
        const { run } = require('node:test');
        const stream = run({ files: [workerData.file], isolation: 'none' });
        let passed = 0;
        let failed = 0;
        stream.on('data', (ev) => {
          if (ev.type === 'test:pass') passed += 1;
          if (ev.type === 'test:fail') failed += 1;
        });
        stream.on('end', () => parentPort.postMessage({ passed, failed }));
        stream.on('error', (err) => { throw err; });
        `,
        { eval: true, workerData: { file } }
      );
      let settled = false;
      w.on('message', (msg) => {
        settled = true;
        if (msg.failed > 0) {
          w.terminate().finally(() => reject(new Error(`Cold worker failed ${file}`)));
        } else {
          w.terminate().then(resolve, resolve);
        }
      });
      w.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      w.on('exit', (code) => {
        if (!settled) {
          settled = true;
          if (code === 0) resolve();
          else reject(new Error(`Cold worker exited with code ${code} on ${file}`));
        }
      });
    });

  const lanes = Array.from({ length: concurrency }, async () => {
    while (idx < filePaths.length) {
      const f = filePaths[idx++];
      await runOne(f);
    }
  });
  await Promise.all(lanes);
  return performance.now() - start;
}

async function main() {
  const { dir, filePaths } = generateSuite();
  const totalTests = FILE_COUNT * TESTS_PER_FILE;
  const cacheDir = path.join(dir, '.edge-test-cache');

  console.log(`\nedge-test Benchmark Suite`);
  console.log(`Workload: ${FILE_COUNT} test files · ${totalTests} tests · concurrency=${CONCURRENCY} · Node ${process.version}\n`);

  try {
    // 1. edge-test (Cold Pool + Cold Cache)
    const tEdgeCold0 = performance.now();
    const edgeCold = await runTests([dir], {
      rootDir: dir,
      isolates: CONCURRENCY,
      bytecodeCache: true,
      diskCache: true,
      cacheDir,
    });
    const edgeColdMs = performance.now() - tEdgeCold0;
    if (!edgeCold.ok || edgeCold.summary.passedTests !== totalTests) {
      throw new Error(`edge-test cold failed: ${JSON.stringify(edgeCold.summary)}`);
    }

    // 2. edge-test (Cold Pool + Warm L2 Disk Bytecode Cache)
    const tEdgeWarmDisk0 = performance.now();
    const edgeWarmDisk = await runTests([dir], {
      rootDir: dir,
      isolates: CONCURRENCY,
      bytecodeCache: true,
      diskCache: true,
      cacheDir,
    });
    const edgeWarmDiskMs = performance.now() - tEdgeWarmDisk0;

    // 3. edge-test (Persistent Watch-Mode Warm V8 Isolate Pool + L1 Cache)
    const persistent = await createEdgeRunner({
      rootDir: dir,
      isolates: CONCURRENCY,
      bytecodeCache: true,
      diskCache: true,
      cacheDir,
    });
    await persistent.run([dir]); // prime warm isolates & L1 caches
    const tEdgeHot0 = performance.now();
    const edgeHot = await persistent.run([dir]);
    const edgeHotMs = performance.now() - tEdgeHot0;
    await persistent.close();

    // 4. Node.js built-in `node --test` (Child process isolation)
    const tNode0 = performance.now();
    execFileSync(process.execPath, ['--test', `--test-concurrency=${CONCURRENCY}`, ...filePaths], {
      cwd: dir,
      stdio: 'pipe',
    });
    const nodeTestMs = performance.now() - tNode0;

    // 5. Cold worker_threads per file (1 fresh v8::Isolate per file)
    const coldWorkerMs = await benchColdWorkerPerFile(filePaths, CONCURRENCY);

    const rows = [
      {
        runner: 'edge-test (Warm V8 Isolates + L1 Cache / Watch)',
        wallMs: edgeHotMs,
        perFileMs: edgeHotMs / FILE_COUNT,
        speedupVsNode: nodeTestMs / edgeHotMs,
        isolation: 'Fresh v8::Context + VFS + Net + SAB Watchdog',
      },
      {
        runner: 'edge-test (Cold Pool + L2 Disk Bytecode Cache)',
        wallMs: edgeWarmDiskMs,
        perFileMs: edgeWarmDiskMs / FILE_COUNT,
        speedupVsNode: nodeTestMs / edgeWarmDiskMs,
        isolation: 'Fresh v8::Context + VFS + Net + SAB Watchdog',
      },
      {
        runner: 'edge-test (Cold Pool + Cold Cache)',
        wallMs: edgeColdMs,
        perFileMs: edgeColdMs / FILE_COUNT,
        speedupVsNode: nodeTestMs / edgeColdMs,
        isolation: 'Fresh v8::Context + VFS + Net + SAB Watchdog',
      },
      {
        runner: 'Cold worker_threads (1 v8::Isolate / file)',
        wallMs: coldWorkerMs,
        perFileMs: coldWorkerMs / FILE_COUNT,
        speedupVsNode: nodeTestMs / coldWorkerMs,
        isolation: 'Fresh Worker thread (no VFS/Net/Watchdog)',
      },
      {
        runner: 'node --test (OS Child Process / file)',
        wallMs: nodeTestMs,
        perFileMs: nodeTestMs / FILE_COUNT,
        speedupVsNode: 1.0,
        isolation: 'Fresh OS Process (no VFS/Net/Watchdog)',
      },
    ];

    console.log(
      `${'Runner Architecture'.padEnd(50)} ${'Total Wall'.padStart(11)} ${'ms/file'.padStart(9)} ${'Speedup'.padStart(9)}`
    );
    console.log('─'.repeat(84));
    for (const r of rows) {
      console.log(
        `${r.runner.padEnd(50)} ${(r.wallMs.toFixed(1) + 'ms').padStart(11)} ${(r.perFileMs.toFixed(2) + 'ms').padStart(9)} ${(r.speedupVsNode.toFixed(2) + 'x').padStart(9)}`
      );
    }

    console.log('\nedge-test Hot-Pool Telemetry Breakdown:');
    console.log(
      `  Fresh V8 Context Realms: ${edgeHot.telemetry.contexts.totalCreated} created ` +
        `(p50=${edgeHot.telemetry.contexts.p50BootUs}µs, p95=${edgeHot.telemetry.contexts.p95BootUs}µs)`
    );
    console.log(
      `  V8 Bytecode Cache:       ${edgeHot.telemetry.bytecodeCache.hitRatePct}% hit rate ` +
        `(L1=${edgeHot.telemetry.bytecodeCache.l1Hits}, L2=${edgeHot.telemetry.bytecodeCache.l2Hits}, miss=${edgeHot.telemetry.bytecodeCache.misses})`
    );
    console.log(
      `  Peak V8 Isolate Heap:    ${edgeHot.telemetry.memoryAndGc.peakHeapMb} MB ` +
        `(GC=${edgeHot.telemetry.memoryAndGc.totalGcMs}ms across ${edgeHot.telemetry.memoryAndGc.gcCycles} cycles)`
    );
    console.log('');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
