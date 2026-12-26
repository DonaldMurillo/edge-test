import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  loadConfig,
  discoverTestFiles,
  partitionTestFiles,
  runTests,
  startDaemon,
  getDaemonStatus,
  runViaDaemon,
  recycleDaemonIsolates,
  stopDaemon,
  daemonRequest,
} from '../../src/index.mjs';

const BIN = path.resolve(import.meta.dirname, '../../bin/edge-test.mjs');

function makeTempProject(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `edge-test-${prefix}-`));
}

describe('Hybrid Auto-Router (Fast V8 Isolate Lane + Heavy Fallback Lane)', () => {
  test('classifies pure JS/TS, jsdom pragmas, TSX, testing-library, proxyquire, and @edge-lane directives accurately', async () => {
    const dir = makeTempProject('hybrid-classify');
    try {
      fs.writeFileSync(path.join(dir, 'pure.test.mjs'), `import { test, expect } from 'edge:test'; test('ok', () => expect(1).toBe(1));\n`);
      fs.writeFileSync(path.join(dir, 'dom.test.ts'), `/** @vitest-environment jsdom */\nimport { test } from 'vitest'; test('dom', () => {});\n`);
      fs.writeFileSync(path.join(dir, 'comp.test.tsx'), `export const el = <div />;\n`);
      fs.writeFileSync(path.join(dir, 'rtl.test.ts'), `import { render } from '@testing-library/react';\n`);
      fs.writeFileSync(path.join(dir, 'pq.test.cjs'), `const proxyquire = require('proxyquire');\n`);
      fs.writeFileSync(path.join(dir, 'forced-heavy.test.mjs'), `// @edge-lane heavy\nimport { test } from 'node:test'; test('h', () => {});\n`);
      fs.writeFileSync(path.join(dir, 'forced-fast.test.ts'), `// @edge-lane fast\n/** @vitest-environment jsdom */\n`);

      const config = await loadConfig({ rootDir: dir, hybrid: true, transpiler: 'native' });
      const discovered = discoverTestFiles([dir], config);
      const { fast, heavy } = partitionTestFiles(discovered, config);

      const fastNames = fast.map((f) => path.basename(f.filePath)).sort();
      const heavyMap = Object.fromEntries(heavy.map((f) => [path.basename(f.filePath), f.laneReason]));

      assert.deepEqual(fastNames, ['forced-fast.test.ts', 'pure.test.mjs']);
      assert.equal(heavyMap['dom.test.ts'], 'pragma:jsdom');
      assert.equal(heavyMap['comp.test.tsx'], 'ext:.tsx:no-transpiler');
      assert.equal(heavyMap['rtl.test.ts'], 'import:browser-dom');
      assert.equal(heavyMap['pq.test.cjs'], 'import:cjs-loader-hook');
      assert.equal(heavyMap['forced-heavy.test.mjs'], 'directive:@edge-lane heavy');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('executes fast lane in V8 Isolates and heavy lane in node:test, merging results into one unified report', async () => {
    const dir = makeTempProject('hybrid-run');
    try {
      fs.writeFileSync(
        path.join(dir, 'fast-a.test.mjs'),
        `import { test, expect } from 'edge:test';
         test('fast lane math', () => { expect(21 * 2).toBe(42); });\n`
      );
      fs.writeFileSync(
        path.join(dir, 'fast-b.test.mjs'),
        `import { test, expect } from 'edge:test';
         test('fast lane string', () => { expect('edge'.toUpperCase()).toBe('EDGE'); });\n`
      );
      fs.writeFileSync(
        path.join(dir, 'heavy-node.test.mjs'),
        `// @edge-lane heavy
         import test from 'node:test';
         import assert from 'node:assert/strict';
         test('heavy lane native node:test', () => { assert.equal(10 + 5, 15); });\n`
      );

      const res = await runTests([dir], {
        rootDir: dir,
        isolates: 2,
        hybrid: true,
        heavyRunner: 'node',
      });

      assert.equal(res.ok, true);
      assert.equal(res.hybrid.enabled, true);
      assert.equal(res.hybrid.fastFiles, 2);
      assert.equal(res.hybrid.heavyFiles, 1);
      assert.equal(res.hybrid.heavyRunner, 'node:test');
      assert.equal(res.summary.totalFiles, 3);
      assert.equal(res.summary.passedFiles, 3);
      assert.equal(res.summary.failedFiles, 0);
      assert.equal(res.summary.passedTests, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Always-On Dedicated Warm Isolate Daemon & Incremental Client', () => {
  test('serves warm Unix-socket runs, incremental reverse-dep invalidation, concurrent requests, and rolling isolate recycling', async () => {
    const dir = makeTempProject('daemon-unix');
    const sockPath = path.join(dir, '.edge-test-cache', 'daemon.sock');
    let daemon = null;

    try {
      fs.writeFileSync(path.join(dir, 'math.mjs'), `export const factor = () => 2;\n`);
      fs.writeFileSync(path.join(dir, 'strings.mjs'), `export const tag = () => 'v1';\n`);
      fs.writeFileSync(
        path.join(dir, 'math.test.mjs'),
        `import { test, expect } from 'edge:test';
         import { factor } from './math.mjs';
         test('uses factor', () => { expect(factor() * 5).toBe(10); });\n`
      );
      fs.writeFileSync(
        path.join(dir, 'strings.test.mjs'),
        `import { test, expect } from 'edge:test';
         import { tag } from './strings.mjs';
         test('uses tag', () => { expect(tag()).toBe('v1'); });\n`
      );

      const config = await loadConfig({
        rootDir: dir,
        isolates: 2,
        daemonSocket: sockPath,
        daemonIdleRecycleMs: 60000,
      });

      daemon = await startDaemon(config);
      assert.equal(fs.existsSync(sockPath), true);
      const sockMode = fs.statSync(sockPath).mode & 0o777;
      assert.equal(sockMode, 0o600, 'Unix socket must be restricted to owner (0600)');

      // Run 1: Warmup full suite (populates reverse dependency graph & bytecode cache)
      const fullRes = await runViaDaemon(config, { targets: [dir], full: true });
      assert.equal(fullRes.ok, true);
      assert.equal(fullRes.summary.totalFiles, 2);
      assert.equal(fullRes.daemon.incremental, false);

      const statusAfterWarm = await getDaemonStatus(config);
      assert.equal(statusAfterWarm.ok, true);
      assert.equal(statusAfterWarm.runner.catalogFiles, 2);
      assert.ok(statusAfterWarm.runner.trackedDependencies >= 4);

      // Edit math.mjs so factor() returns 3 -> math.test.mjs should fail, strings.test.mjs should NOT run!
      fs.writeFileSync(path.join(dir, 'math.mjs'), `export const factor = () => 3;\n`);
      const incFail = await runViaDaemon(config, {
        targets: [dir],
        changedFiles: ['math.mjs'],
      });
      assert.equal(incFail.ok, false);
      assert.equal(incFail.daemon.incremental, true);
      assert.equal(incFail.summary.totalFiles, 1, 'Only math.test.mjs should be impacted by math.mjs');
      assert.equal(path.basename(incFail.files[0].filePath), 'math.test.mjs');

      // Fix math.mjs back to factor() = 2 -> incremental run passes in milliseconds!
      fs.writeFileSync(path.join(dir, 'math.mjs'), `export const factor = () => 2;\n`);
      const incPass = await runViaDaemon(config, {
        targets: [dir],
        changedFiles: ['math.mjs'],
      });
      assert.equal(incPass.ok, true);
      assert.equal(incPass.daemon.incremental, true);
      assert.equal(incPass.summary.totalFiles, 1);

      // Concurrent client requests (multiplexed queue)
      const [c1, c2, c3] = await Promise.all([
        runViaDaemon(config, { targets: [dir], changedFiles: ['math.mjs'] }),
        runViaDaemon(config, { targets: [dir], changedFiles: ['strings.mjs'] }),
        runViaDaemon(config, { targets: [dir], full: true }),
      ]);
      assert.equal(c1.ok, true);
      assert.equal(c1.summary.totalFiles, 1);
      assert.equal(c2.ok, true);
      assert.equal(c2.summary.totalFiles, 1);
      assert.equal(c3.ok, true);
      assert.equal(c3.summary.totalFiles, 2);

      // Cloudflare-style Rolling Isolate Recycling
      const beforeIds = (await getDaemonStatus(config)).runner.pool.isolates.map((i) => i.id);
      const recycleRes = await recycleDaemonIsolates(config, { force: true });
      assert.equal(recycleRes.ok, true);
      assert.equal(recycleRes.recycled.length, 2);
      const afterIds = (await getDaemonStatus(config)).runner.pool.isolates.map((i) => i.id);
      assert.notDeepEqual(afterIds, beforeIds, 'Rolling recycle should swap in fresh isolate IDs');

      // Daemon still serves runs cleanly immediately after rolling recycle
      const postRecycle = await runViaDaemon(config, { targets: [dir], full: true });
      assert.equal(postRecycle.ok, true);
      assert.equal(postRecycle.summary.passedFiles, 2);
    } finally {
      if (daemon) await daemon.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces Bearer token auth in TCP HTTP mode and supports CLI daemon lifecycle (--auto-start -> status -> stop)', async () => {
    const dir = makeTempProject('daemon-cli');
    const sockPath = path.join(dir, '.edge-test-cache', 'cli-daemon.sock');
    let httpDaemon = null;

    try {
      fs.writeFileSync(
        path.join(dir, 'smoke.test.mjs'),
        `import { test, expect } from 'edge:test'; test('daemon smoke', () => expect(true).toBe(true));\n`
      );

      // Part A: HTTP Bearer Token Auth check
      const httpCfg = await loadConfig({
        rootDir: dir,
        isolates: 1,
        daemonPort: 0, // ephemeral localhost port
        daemonToken: 'secret-ci-token',
      });
      // Bind ephemeral port via listen(0)
      httpDaemon = await startDaemon({ ...httpCfg, daemonPort: 19847 });
      const badCfg = { ...httpCfg, daemonPort: 19847, daemonToken: 'wrong-token' };
      await assert.rejects(
        () => daemonRequest(badCfg, 'GET', '/status'),
        (err) => err.statusCode === 401
      );
      const okStatus = await daemonRequest({ ...httpCfg, daemonPort: 19847 }, 'GET', '/status');
      assert.equal(okStatus.ok, true);
      await httpDaemon.close();
      httpDaemon = null;

      // Part B: End-to-end CLI `client --auto-start` -> `daemon status` -> `daemon stop`
      const runOut = execFileSync(
        process.execPath,
        [
          BIN,
          'client',
          dir,
          `--root=${dir}`,
          `--daemon-socket=${sockPath}`,
          '--isolates=1',
          '--auto-start',
          '--reporter=json',
        ],
        { encoding: 'utf8', timeout: 20000 }
      );
      const parsedRun = JSON.parse(runOut);
      assert.equal(parsedRun.ok, true);
      assert.equal(parsedRun.summary.passedTests, 1);
      assert.ok(parsedRun.daemon?.pid > 0);

      const statusOut = execFileSync(
        process.execPath,
        [BIN, 'daemon', 'status', `--root=${dir}`, `--daemon-socket=${sockPath}`],
        { encoding: 'utf8', timeout: 10000 }
      );
      const parsedStatus = JSON.parse(statusOut);
      assert.equal(parsedStatus.ok, true);
      assert.equal(parsedStatus.stats.totalRuns, 1);

      const stopOut = execFileSync(
        process.execPath,
        [BIN, 'daemon', 'stop', `--root=${dir}`, `--daemon-socket=${sockPath}`],
        { encoding: 'utf8', timeout: 10000 }
      );
      const parsedStop = JSON.parse(stopOut);
      assert.equal(parsedStop.shuttingDown, true);
    } finally {
      if (httpDaemon) await httpDaemon.close();
      try {
        await stopDaemon({ daemonSocket: sockPath });
      } catch {
        // already stopped
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
