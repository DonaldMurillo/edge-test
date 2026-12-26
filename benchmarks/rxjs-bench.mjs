#!/usr/bin/env node
/**
 * Large Real-World Reactive Engine Benchmark: ReactiveX/rxjs (v9 beta)
 * Benchmarks BOTH of RxJS's main Vitest suites:
 *   1. `src` (106 .spec.ts files, 750 tests — core operators & Web Observable extensions)
 *   2. `ported-cold` (`test/ported/cold`: 147 .spec.ts files, 2,338 marble tests)
 *
 * Usage:
 *   node benchmarks/rxjs-bench.mjs <suite: src|cold> <mode: edge|vitest-noiso|vitest-threads|vitest-forks|vitest-vm>
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner } from '../src/index.mjs';

const REPO_DIR = '/home/antigravity/eval-repos/rxjs/packages/rxjs';
const VITEST_BIN = '/home/antigravity/eval-repos/rxjs/node_modules/.bin/vitest';

const RXJS_ALIAS = {
  '@rxjs/test': path.resolve(REPO_DIR, '../test/src/index.ts'),
  rxjs: path.resolve(REPO_DIR, 'src/index.ts'),
};

function makeEdgeConfig(suite) {
  const base = {
    rootDir: REPO_DIR,
    isolates: 4,
    memoryLimitMb: 256,
    timeoutMs: 15000,
    cpuLimitMs: 15000,
    alias: RXJS_ALIAS,
  };
  if (suite === 'cold') {
    base.setupFiles = ['test/ported/setup.ts'];
    base.env = { RXJS_NEXT_TEST_MODE: 'cold' };
  }
  return base;
}

function getTargetDir(suite) {
  return suite === 'cold' ? 'test/ported/cold' : 'src';
}

function runWithKernelRss(cmd, args, cwd, envExtra = {}, timeoutSec = 150) {
  const pyHelper = `
import json, os, resource, subprocess, sys, time
env = os.environ.copy()
env.update(${JSON.stringify(envExtra)})
t0 = time.perf_counter()
try:
    p = subprocess.run(sys.argv[1:], cwd=${JSON.stringify(cwd)}, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=${timeoutSec})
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

async function runEdgeChild(suite, outFile) {
  const runner = await createEdgeRunner(makeEdgeConfig(suite));
  const res = await runner.run([getTargetDir(suite)]);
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
    await runEdgeChild(process.argv[3], process.argv[4]);
    return;
  }

  const suite = process.argv[2] || 'cold';
  const mode = process.argv[3] || 'edge';
  const want = (m) => mode === 'all' || mode === m;
  const target = getTargetDir(suite);
  const envExtra = suite === 'cold' ? { RXJS_NEXT_TEST_MODE: 'cold' } : {};
  const vitestBaseArgs =
    suite === 'cold'
      ? ['run', '--config', 'vitest.ported.config.ts', '--fileParallelism', '--maxWorkers=4']
      : ['run', 'src', '--maxWorkers=4'];

  console.log(`RxJS v9 Suite [${suite}] (${target}):\n`);

  if (want('edge')) {
    fs.rmSync(path.join(REPO_DIR, '.edge-test-cache'), { recursive: true, force: true });

    const edgeCold = runWithKernelRss(
      process.execPath,
      [import.meta.filename, '--run-edge-once', suite, `/tmp/rxjs-${suite}-cold.json`],
      REPO_DIR
    );
    const coldData = JSON.parse(fs.readFileSync(`/tmp/rxjs-${suite}-cold.json`, 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + Cold Cache)',
      wallMs: edgeCold.wallMs,
      peakRssMb: edgeCold.peakRssMb,
      detail: `files=${coldData.summary.passedFiles}/${coldData.summary.totalFiles} tests=${coldData.summary.passedTests}/${coldData.summary.totalTests} (cache=${coldData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${coldData.telemetry.contexts.p50BootUs}µs)`,
    });

    const edgeWarm = runWithKernelRss(
      process.execPath,
      [import.meta.filename, '--run-edge-once', suite, `/tmp/rxjs-${suite}-warm.json`],
      REPO_DIR
    );
    const warmData = JSON.parse(fs.readFileSync(`/tmp/rxjs-${suite}-warm.json`, 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + L2 Disk Cache)',
      wallMs: edgeWarm.wallMs,
      peakRssMb: edgeWarm.peakRssMb,
      detail: `files=${warmData.summary.passedFiles}/${warmData.summary.totalFiles} tests=${warmData.summary.passedTests}/${warmData.summary.totalTests} (cache=${warmData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${warmData.telemetry.contexts.p50BootUs}µs)`,
    });

    const runner = await createEdgeRunner(makeEdgeConfig(suite));
    await runner.run([target]);
    const tHot0 = performance.now();
    const hotData = await runner.run([target]);
    const hotWallMs = performance.now() - tHot0;
    const hotRssMb = process.memoryUsage().rss / (1024 * 1024);
    await runner.close();
    printRow({
      name: 'edge-test (Warm Isolates / Watch Mode)',
      wallMs: hotWallMs,
      peakRssMb: hotRssMb,
      detail: `files=${hotData.summary.passedFiles}/${hotData.summary.totalFiles} tests=${hotData.summary.passedTests}/${hotData.summary.totalTests} (cache=${hotData.telemetry.bytecodeCache.hitRatePct}%, p50Realm=${hotData.telemetry.contexts.p50BootUs}µs)`,
    });
  }

  if (want('vitest-noiso')) {
    const res = runWithKernelRss(VITEST_BIN, [...vitestBaseArgs, '--no-isolate'], REPO_DIR, envExtra);
    printRow({
      name: 'Vitest (no-isolate — ZERO isolation)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-threads')) {
    const res = runWithKernelRss(VITEST_BIN, [...vitestBaseArgs, '--pool=threads', '--isolate'], REPO_DIR, envExtra);
    printRow({
      name: 'Vitest (pool=threads, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-forks')) {
    const res = runWithKernelRss(VITEST_BIN, [...vitestBaseArgs, '--pool=forks', '--isolate'], REPO_DIR, envExtra);
    printRow({
      name: 'Vitest (pool=forks, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest-vm')) {
    const res = runWithKernelRss(VITEST_BIN, [...vitestBaseArgs, '--pool=vmThreads', '--isolate'], REPO_DIR, envExtra);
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
