#!/usr/bin/env node
/**
 * Large Real-World Repo Benchmark: toss/es-toolkit (711 .spec.ts files, 5,373 tests)
 * Usage:
 *   node benchmarks/es-toolkit-bench.mjs [all|edge|vitest-noiso|vitest-threads|vitest-forks|vitest-vm]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner } from '../src/index.mjs';

const REPO_DIR = '/home/antigravity/eval-repos/es-toolkit';
const VITEST_BIN = path.join(REPO_DIR, 'node_modules/.bin/vitest');
const EDGE_BIN = path.resolve(import.meta.dirname, '../bin/edge-test.mjs');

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
      "tail": (p.stdout + "\\n" + p.stderr)[-2400:]
    }))
except subprocess.TimeoutExpired as e:
    dt_ms = (time.perf_counter() - t0) * 1000.0
    rss_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    print(json.dumps({
      "wallMs": dt_ms,
      "peakRssMb": rss_kb / 1024.0,
      "exitCode": -1,
      "timedOut": True,
      "tail": ((e.stdout or "") + "\\n" + (e.stderr or ""))[-2400:]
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
  return lines.join(' | ') || `exit=${res.exitCode} ${clean.trim().slice(-140)}`;
}

function printRow(r) {
  console.log(
    `${r.name.padEnd(42)} ${(r.wallMs / 1000).toFixed(2).padStart(8)}s  ${(r.peakRssMb.toFixed(0) + ' MB').padStart(9)}  ${r.detail}`
  );
}

async function main() {
  const mode = process.argv[2] || 'all';
  const want = (m) => mode === 'all' || mode === m;

  if (want('edge')) {
    fs.rmSync(path.join(REPO_DIR, '.edge-test-cache'), { recursive: true, force: true });

    const edgeCold = runWithKernelRss(
      process.execPath,
      [
        EDGE_BIN,
        'src',
        `--root=${REPO_DIR}`,
        '--isolates=4',
        '--memory-limit=256',
        '--cpu-limit=3000',
        '--reporter=json',
        '--report-file=/tmp/es-cold.json',
      ],
      REPO_DIR
    );
    const coldData = JSON.parse(fs.readFileSync('/tmp/es-cold.json', 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + Cold Cache)',
      wallMs: edgeCold.wallMs,
      peakRssMb: edgeCold.peakRssMb,
      detail: `files=${coldData.summary.passedFiles}/${coldData.summary.totalFiles} tests=${coldData.summary.passedTests}/${coldData.summary.totalTests} (cache=${coldData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${coldData.telemetry.contexts.p50BootUs}µs, evictions=${coldData.telemetry.isolates.evictionsTotal})`,
    });

    const edgeWarm = runWithKernelRss(
      process.execPath,
      [
        EDGE_BIN,
        'src',
        `--root=${REPO_DIR}`,
        '--isolates=4',
        '--memory-limit=256',
        '--cpu-limit=3000',
        '--reporter=json',
        '--report-file=/tmp/es-warm.json',
      ],
      REPO_DIR
    );
    const warmData = JSON.parse(fs.readFileSync('/tmp/es-warm.json', 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + L2 Disk Cache)',
      wallMs: edgeWarm.wallMs,
      peakRssMb: edgeWarm.peakRssMb,
      detail: `files=${warmData.summary.passedFiles}/${warmData.summary.totalFiles} tests=${warmData.summary.passedTests}/${warmData.summary.totalTests} (cache=${warmData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${warmData.telemetry.contexts.p50BootUs}µs, evictions=${warmData.telemetry.isolates.evictionsTotal})`,
    });

    const runner = await createEdgeRunner({
      rootDir: REPO_DIR,
      isolates: 4,
      memoryLimitMb: 256,
      cpuLimitMs: 3000,
    });
    await runner.run(['src']);
    const tHot0 = performance.now();
    const hotData = await runner.run(['src']);
    const hotWallMs = performance.now() - tHot0;
    const hotRssMb = process.memoryUsage().rss / (1024 * 1024);
    await runner.close();
    printRow({
      name: 'edge-test (Warm Isolates / Watch Mode)',
      wallMs: hotWallMs,
      peakRssMb: hotRssMb,
      detail: `files=${hotData.summary.passedFiles}/${hotData.summary.totalFiles} tests=${hotData.summary.passedTests}/${hotData.summary.totalTests} (cache=${hotData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${hotData.telemetry.contexts.p50BootUs}µs, evictions=${hotData.telemetry.isolates.evictionsTotal})`,
    });
  }

  if (want('vitest-noiso')) {
    const res = runWithKernelRss(VITEST_BIN, ['run', 'src', '--no-isolate', '--maxWorkers=4'], REPO_DIR);
    printRow({
      name: 'Vitest (no-isolate — ZERO isolation)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-threads')) {
    const res = runWithKernelRss(VITEST_BIN, ['run', 'src', '--pool=threads', '--isolate', '--maxWorkers=4'], REPO_DIR);
    printRow({
      name: 'Vitest (pool=threads, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-forks')) {
    const res = runWithKernelRss(VITEST_BIN, ['run', 'src', '--pool=forks', '--isolate', '--maxWorkers=4'], REPO_DIR);
    printRow({
      name: 'Vitest (pool=forks, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-vm')) {
    const res = runWithKernelRss(VITEST_BIN, ['run', 'src', '--pool=vmThreads', '--maxWorkers=4'], REPO_DIR);
    printRow({
      name: 'Vitest (pool=vmThreads)',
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
