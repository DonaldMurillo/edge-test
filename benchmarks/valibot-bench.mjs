#!/usr/bin/env node
/**
 * Real-World Open-Source Repo Benchmark: fabian-hiller/valibot (283 .test.ts files, ~3,316 tests)
 * Races `edge-test` against real Vitest across every isolation architecture:
 *   1. edge-test (Cold Pool + Cold Cache, full per-file V8 Context + CoW VFS + Net + Watchdog)
 *   2. edge-test (Cold Pool + Warm L2 Disk Bytecode Cache)
 *   3. edge-test (Persistent Warm V8 Isolates / Watch Mode + L1 Cache)
 *   4. Vitest (pool=forks, isolate=true, env=node)
 *   5. Vitest (pool=threads, isolate=true, env=node)
 *   6. Vitest (pool=vmThreads, env=node)
 *   7. Vitest (env=node, no-isolate — zero isolation)
 *   8. Vitest (Valibot's actual repo config: jsdom + no-isolate)
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner } from '../src/index.mjs';

const VALIBOT_LIB = '/home/antigravity/eval-repos/valibot/library';
const VITEST_BIN = path.join(VALIBOT_LIB, 'node_modules/.bin/vitest');
const EDGE_BIN = path.resolve(import.meta.dirname, '../bin/edge-test.mjs');

function runWithKernelRss(cmd, args, cwd) {
  const pyHelper = `
import json, resource, subprocess, sys, time
t0 = time.perf_counter()
p = subprocess.run(sys.argv[1:], cwd=${JSON.stringify(cwd)}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
dt_ms = (time.perf_counter() - t0) * 1000.0
rss_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
print(json.dumps({
  "wallMs": dt_ms,
  "peakRssMb": rss_kb / 1024.0,
  "exitCode": p.returncode,
  "tail": (p.stdout + "\\n" + p.stderr)[-2000:]
}))
`;
  const raw = execFileSync('python3', ['-c', pyHelper, cmd, ...args], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

function extractVitestCounts(tail) {
  const clean = tail.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = clean
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(Test Files|Tests|Duration)\s/.test(l));
  return lines.join(' | ');
}

async function main() {
  const defaultCacheDir = path.join(VALIBOT_LIB, '.edge-test-cache');
  fs.rmSync(defaultCacheDir, { recursive: true, force: true });

  console.log('\nReal-World Benchmark: fabian-hiller/valibot (283 TypeScript test files, ~3,316 tests, 4 cores)\n');

  const results = [];

  // 1. edge-test Cold Pool + Cold Cache
  const edgeCold = runWithKernelRss(
    process.execPath,
    [
      EDGE_BIN,
      'src',
      `--root=${VALIBOT_LIB}`,
      '--isolates=4',
      '--memory-limit=192',
      '--reporter=json',
      '--report-file=/tmp/valibot-cold.json',
    ],
    VALIBOT_LIB
  );
  const coldData = JSON.parse(fs.readFileSync('/tmp/valibot-cold.json', 'utf8'));
  results.push({
    name: 'edge-test (Cold Pool + Cold Cache)',
    isolation: 'V8 Context + VFS + Net + Watchdog',
    wallMs: edgeCold.wallMs,
    peakRssMb: edgeCold.peakRssMb,
    files: `${coldData.summary.passedFiles}/${coldData.summary.totalFiles}`,
    tests: `${coldData.summary.passedTests}/${coldData.summary.totalTests}`,
    extra: `cache=${coldData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${coldData.telemetry.contexts.p50BootUs}µs`,
  });

  // 2. edge-test Cold Pool + Warm L2 Disk Bytecode Cache
  const edgeWarmDisk = runWithKernelRss(
    process.execPath,
    [
      EDGE_BIN,
      'src',
      `--root=${VALIBOT_LIB}`,
      '--isolates=4',
      '--memory-limit=192',
      '--reporter=json',
      '--report-file=/tmp/valibot-warm-disk.json',
    ],
    VALIBOT_LIB
  );
  const warmDiskData = JSON.parse(fs.readFileSync('/tmp/valibot-warm-disk.json', 'utf8'));
  results.push({
    name: 'edge-test (Cold Pool + L2 Disk Cache)',
    isolation: 'V8 Context + VFS + Net + Watchdog',
    wallMs: edgeWarmDisk.wallMs,
    peakRssMb: edgeWarmDisk.peakRssMb,
    files: `${warmDiskData.summary.passedFiles}/${warmDiskData.summary.totalFiles}`,
    tests: `${warmDiskData.summary.passedTests}/${warmDiskData.summary.totalTests}`,
    extra: `cache=${warmDiskData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${warmDiskData.telemetry.contexts.p50BootUs}µs`,
  });

  // 3. edge-test Persistent Warm V8 Isolates (Watch Mode + L1 Cache)
  const runner = await createEdgeRunner({
    rootDir: VALIBOT_LIB,
    isolates: 4,
    memoryLimitMb: 192,
  });
  await runner.run(['src']); // warm isolates & L1 bytecode cache
  const tHot0 = performance.now();
  const hotData = await runner.run(['src']);
  const hotWallMs = performance.now() - tHot0;
  const hotRssMb = process.memoryUsage().rss / (1024 * 1024);
  await runner.close();
  results.push({
    name: 'edge-test (Warm Isolates / Watch Mode)',
    isolation: 'V8 Context + VFS + Net + Watchdog',
    wallMs: hotWallMs,
    peakRssMb: hotRssMb,
    files: `${hotData.summary.passedFiles}/${hotData.summary.totalFiles}`,
    tests: `${hotData.summary.passedTests}/${hotData.summary.totalTests}`,
    extra: `cache=${hotData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${hotData.telemetry.contexts.p50BootUs}µs`,
  });

  // 4. Vitest pool=forks --isolate (OS process isolation)
  const vForks = runWithKernelRss(
    VITEST_BIN,
    ['run', '--environment=node', '--pool=forks', '--isolate', '--maxWorkers=4'],
    VALIBOT_LIB
  );
  results.push({
    name: 'Vitest (pool=forks, isolate=true, node)',
    isolation: 'OS Child Process per file',
    wallMs: vForks.wallMs,
    peakRssMb: vForks.peakRssMb,
    files: extractVitestCounts(vForks.tail),
    tests: '',
    extra: '',
  });

  // 5. Vitest pool=threads --isolate
  const vThreads = runWithKernelRss(
    VITEST_BIN,
    ['run', '--environment=node', '--pool=threads', '--isolate', '--maxWorkers=4'],
    VALIBOT_LIB
  );
  results.push({
    name: 'Vitest (pool=threads, isolate=true, node)',
    isolation: 'Worker Thread per file',
    wallMs: vThreads.wallMs,
    peakRssMb: vThreads.peakRssMb,
    files: extractVitestCounts(vThreads.tail),
    tests: '',
    extra: '',
  });

  // 6. Vitest pool=vmThreads
  const vVmThreads = runWithKernelRss(
    VITEST_BIN,
    ['run', '--environment=node', '--pool=vmThreads', '--maxWorkers=4'],
    VALIBOT_LIB
  );
  results.push({
    name: 'Vitest (pool=vmThreads, node)',
    isolation: 'VM Context (no VFS/Net/Watchdog)',
    wallMs: vVmThreads.wallMs,
    peakRssMb: vVmThreads.peakRssMb,
    files: extractVitestCounts(vVmThreads.tail),
    tests: '',
    extra: '',
  });

  // 7. Vitest --no-isolate (env=node)
  const vNoIso = runWithKernelRss(
    VITEST_BIN,
    ['run', '--environment=node', '--no-isolate', '--maxWorkers=4'],
    VALIBOT_LIB
  );
  results.push({
    name: 'Vitest (no-isolate, node — ZERO isolation)',
    isolation: 'None (shared globals/modules)',
    wallMs: vNoIso.wallMs,
    peakRssMb: vNoIso.peakRssMb,
    files: extractVitestCounts(vNoIso.tail),
    tests: '',
    extra: '',
  });

  // 8. Vitest default repo config (jsdom + no-isolate)
  const vJsdom = runWithKernelRss(VITEST_BIN, ['run', '--maxWorkers=4'], VALIBOT_LIB);
  results.push({
    name: 'Vitest (Valibot default: jsdom + no-iso)',
    isolation: 'None (jsdom, shared state)',
    wallMs: vJsdom.wallMs,
    peakRssMb: vJsdom.peakRssMb,
    files: extractVitestCounts(vJsdom.tail),
    tests: '',
    extra: '',
  });

  console.log(
    `${'Runner / Mode'.padEnd(44)} ${'Wall Time'.padStart(10)} ${'Peak RSS'.padStart(10)}  Details`
  );
  console.log('─'.repeat(106));
  for (const r of results) {
    const detail = r.tests ? `files=${r.files} tests=${r.tests} (${r.extra})` : r.files;
    console.log(
      `${r.name.padEnd(44)} ${(r.wallMs / 1000).toFixed(2).padStart(8)}s  ${(r.peakRssMb.toFixed(0) + ' MB').padStart(9)}  ${detail}`
    );
  }
  console.log('');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
