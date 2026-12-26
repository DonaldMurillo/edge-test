#!/usr/bin/env node
/**
 * Real-World Heavy CJS + Live HTTP Server Benchmark: fastify/fastify (201 .test.js files)
 * Compares `edge-test` against Fastify's native `node:test` (`borp`) on 4 cores.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REPO_DIR = '/home/antigravity/eval-repos/fastify';
const EDGE_BIN = path.resolve(import.meta.dirname, '../bin/edge-test.mjs');
const BORP_BIN = path.join(REPO_DIR, 'node_modules/.bin/borp');

function runWithKernelRss(cmd, args, cwd, timeoutSec = 180) {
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

function printRow(label, wallMs, peakRssMb, detail) {
  console.log(
    `${label.padEnd(44)} ${(wallMs / 1000).toFixed(2).padStart(8)}s  ${(peakRssMb.toFixed(0) + ' MB').padStart(9)}  ${detail}`
  );
}

async function main() {
  console.log('\nReal-World Heavy CJS + Live HTTP Server Benchmark: fastify/fastify (201 files, 4 cores)\n');
  console.log(`${'Runner / Mode'.padEnd(44)} ${'Wall Time'.padStart(10)} ${'Peak RSS'.padStart(10)}  Details`);
  console.log('─'.repeat(115));

  // 1. edge-test (Warm L2 Disk Bytecode Cache, 4 Isolates, allowlist localhost)
  const edgeRes = runWithKernelRss(
    process.execPath,
    [
      EDGE_BIN,
      'test',
      `--root=${REPO_DIR}`,
      '--isolates=4',
      '--network=allowlist',
      '--memory-limit=256',
      '--cpu-limit=5000',
      '--timeout=10000',
      '--file-timeout=45000',
      '--reporter=json',
      '--report-file=/tmp/fastify-edge-2.json',
    ],
    REPO_DIR
  );
  const edgeJson = JSON.parse(fs.readFileSync('/tmp/fastify-edge-2.json', 'utf8'));
  const s = edgeJson.summary;
  const t = edgeJson.telemetry;
  printRow(
    'edge-test (V8 Isolates + CoW VFS + Allowlist)',
    edgeRes.wallMs,
    edgeRes.peakRssMb,
    `files=${s.passedFiles}/${s.totalFiles} tests=${s.passedTests}/${s.totalTests} (cache=${t.bytecodeCache.hitRatePct}%, p50Realm=${t.contexts.p50BootUs}µs, evictions=${t.isolates.evictionsTotal})`
  );

  // 2. Fastify's own `borp` (native `node:test` child processes, concurrency=4)
  const borpRes = runWithKernelRss(
    BORP_BIN,
    ['--concurrency=4', '--reporter=dot'],
    REPO_DIR
  );
  const cleanBorp = borpRes.tail.replace(/\x1b\[[0-9;]*m/g, '');
  const borpSummary = cleanBorp
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(tests|pass|fail|suites|skipped|duration|ok|not ok|# )/.test(l))
    .slice(-6)
    .join(' | ');
  printRow(
    'Fastify native `borp` (`node:test`, 4 procs)',
    borpRes.wallMs,
    borpRes.peakRssMb,
    borpSummary || `exit=${borpRes.exitCode}`
  );

  // Print top remaining failure reasons in edge-test for honest engineering breakdown
  const cats = new Map();
  for (const f of edgeJson.files) {
    if (f.fileError) {
      const k = 'FILE: ' + f.fileError.message.replace(/\n[\s\S]*/, '').slice(0, 85);
      cats.set(k, (cats.get(k) || 0) + 1);
    }
    for (const tst of f.tests.filter((x) => x.status === 'failed')) {
      const k = 'TEST: ' + (tst.error?.message || '').replace(/\n[\s\S]*/, '').slice(0, 85);
      cats.set(k, (cats.get(k) || 0) + 1);
    }
  }
  console.log('\nTop remaining edge-test failure categories on Fastify:');
  for (const [k, v] of Array.from(cats.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(`  ${String(v).padStart(3)}  ${k}`);
  }
  console.log('');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
