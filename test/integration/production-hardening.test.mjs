import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import {
  EdgeVFS,
  ERROR_CODES,
  formatJunitReport,
  getDaemonHealth,
  getDaemonMetrics,
  getDaemonReady,
  loadConfig,
  runTests,
  runViaDaemon,
  startDaemon,
  daemonRequest,
} from '../../src/index.mjs';

const BIN = fileURLToPath(new URL('../../bin/edge-test.mjs', import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `edge-prod-${prefix}-`));
}

describe('Production Security, Remote CoW Offloading, Ops Endpoints, & JUnit XML', () => {
  test('strips daemon tokens and host secrets from sandboxed process.env while allowing explicit capability env', async () => {
    const dir = makeTempDir('env-sanitize');
    const prevToken = process.env.EDGE_TEST_TOKEN;
    const prevSecret = process.env.MY_CLOUD_SECRET_KEY;
    process.env.EDGE_TEST_TOKEN = 'super-secret-daemon-token';
    process.env.MY_CLOUD_SECRET_KEY = 'top-secret-aws-value';

    try {
      fs.writeFileSync(
        path.join(dir, 'env-check.test.mjs'),
        `import { test, expect } from 'edge:test';
         test('host secrets are hidden, explicit bindings visible', () => {
           expect(process.env.EDGE_TEST_TOKEN).toBeUndefined();
           expect(process.env.MY_CLOUD_SECRET_KEY).toBeUndefined();
           expect(process.env.PUBLIC_FEATURE_FLAG).toBe('enabled');
           expect(typeof ReadableStreamDefaultController).toBe('function');
         });\n`
      );

      const res = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        env: { PUBLIC_FEATURE_FLAG: 'enabled' },
      });
      assert.equal(res.ok, true, JSON.stringify(res.files?.[0]?.tests || res.files?.[0]?.fileError));
      assert.equal(res.summary.passedTests, 1);
    } finally {
      if (prevToken === undefined) delete process.env.EDGE_TEST_TOKEN;
      else process.env.EDGE_TEST_TOKEN = prevToken;
      if (prevSecret === undefined) delete process.env.MY_CLOUD_SECRET_KEY;
      else process.env.MY_CLOUD_SECRET_KEY = prevSecret;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('blocks VFS symlink escape outside allowedRoots', () => {
    const sandboxDir = makeTempDir('vfs-root');
    const outsideDir = makeTempDir('vfs-outside');

    try {
      const secretFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(secretFile, 'TOP_SECRET');
      const linkPath = path.join(sandboxDir, 'escape-link.txt');
      fs.symlinkSync(secretFile, linkPath);

      const vfs = new EdgeVFS({
        mode: 'cow',
        cwd: sandboxDir,
        allowedRoots: [sandboxDir],
      });

      assert.throws(
        () => vfs.readFileSync(linkPath, 'utf8'),
        (err) => err?.code === ERROR_CODES.FS_DENIED && /symlink escape/i.test(err.message)
      );
    } finally {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('enforces non-loopback auth guard, constant-time auth, path traversal blocking, git-ref validation, secret redaction, and /health /ready /metrics', async () => {
    const dir = makeTempDir('daemon-sec');
    let daemon = null;

    try {
      fs.writeFileSync(
        path.join(dir, 'ok.test.mjs'),
        `import { test, expect } from 'edge:test';
         test('passes', () => expect(1 + 1).toBe(2));\n`
      );

      // 1. Refuse non-loopback bind without token
      const unsafeCfg = await loadConfig({
        rootDir: dir,
        isolates: 1,
        daemonHost: '0.0.0.0',
        daemonPort: 0,
        daemonToken: null,
      });
      await assert.rejects(
        () => startDaemon(unsafeCfg),
        /Refusing to bind edge-test daemon to non-loopback host/
      );

      // 2. Start authenticated localhost daemon on ephemeral port
      const token = 'prod-token-9f8e7d6c5b4a';
      const cfg = await loadConfig({
        rootDir: dir,
        isolates: 1,
        daemonHost: '127.0.0.1',
        daemonPort: 0,
        daemonToken: token,
        env: { INTERNAL_SECRET: 'do-not-leak-in-http-json' },
      });
      daemon = await startDaemon(cfg);
      const port = daemon.listeningAddress.port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const authedCfg = { ...cfg, daemonUrl: baseUrl, daemonToken: token };
      const unauthCfg = { ...cfg, daemonUrl: baseUrl, daemonToken: null };
      const wrongCfg = { ...cfg, daemonUrl: baseUrl, daemonToken: 'wrong-token' };

      // Unauthenticated /health & /ready probes work without leaking rootDir or pid
      const pubHealth = await getDaemonHealth(unauthCfg);
      assert.equal(pubHealth.ok, true);
      assert.equal(pubHealth.status, 'ok');
      assert.equal(pubHealth.rootDir, undefined);
      assert.equal(pubHealth.pid, undefined);

      const ready = await getDaemonReady(unauthCfg);
      assert.equal(ready.ok, true);
      assert.equal(ready.ready, true);
      assert.equal(ready.readyIsolates, 1);

      // Auth-gated endpoints return 401 when unauthenticated or wrong token
      for (const ep of [
        ['GET', '/status', null],
        ['GET', '/metrics', null],
        ['POST', '/run', { targets: [] }],
        ['POST', '/invalidate', { files: [] }],
      ]) {
        await assert.rejects(
          () => daemonRequest(wrongCfg, ep[0], ep[1], ep[2]),
          (err) => err.statusCode === 401
        );
      }

      // Path traversal blocked with 400
      await assert.rejects(
        () => daemonRequest(authedCfg, 'POST', '/run', { targets: ['../../etc/passwd'] }),
        (err) => err.statusCode === 400 && /Path traversal/i.test(err.message)
      );
      await assert.rejects(
        () => daemonRequest(authedCfg, 'POST', '/run', { overlayFiles: { '../escape.js': 'export const x = 1;' } }),
        (err) => err.statusCode === 400 && /Path traversal/i.test(err.message)
      );
      await assert.rejects(
        () => daemonRequest(authedCfg, 'POST', '/invalidate', { files: ['/etc/hosts'] }),
        (err) => err.statusCode === 400 && /Path traversal/i.test(err.message)
      );

      // Git flag injection blocked with 400
      await assert.rejects(
        () => daemonRequest(authedCfg, 'POST', '/run', { since: '--output=/tmp/pwn' }),
        (err) => err.statusCode === 400 && /Unsafe git ref/i.test(err.message)
      );

      // Valid run redacts daemonToken & env from response config
      const runRes = await runViaDaemon(authedCfg, { targets: ['.'], full: true }, { syncOverlay: false });
      assert.equal(runRes.ok, true);
      assert.equal(runRes.config.daemonToken, undefined, 'daemonToken must never leak in HTTP responses');
      assert.equal(runRes.config.env, undefined, 'config.env must never leak in HTTP responses');

      // Prometheus /metrics format verification
      const metrics = await getDaemonMetrics(authedCfg);
      assert.match(metrics, /edge_test_up 1/);
      assert.match(metrics, /edge_test_ready 1/);
      assert.match(metrics, /edge_test_runs_total 1/);
      assert.match(metrics, /edge_test_shared_bytecode_bytes \d+/);
    } finally {
      if (daemon) await daemon.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('offloads local uncommitted edits, new files, and VFS data to a remote daemon via CoW overlay without touching server disk', async () => {
    const serverDir = makeTempDir('remote-server');
    const clientDir = makeTempDir('remote-client');
    let daemon = null;

    try {
      // Seed clean "deployed" repo on serverDir
      fs.writeFileSync(path.join(serverDir, 'math.mjs'), `export const factor = () => 2;\n`);
      fs.writeFileSync(path.join(serverDir, 'strings.mjs'), `export const tag = () => 'server-v1';\n`);
      fs.writeFileSync(path.join(serverDir, 'fixture.txt'), `SERVER_ORIGINAL_DATA`);
      fs.writeFileSync(
        path.join(serverDir, 'math.test.mjs'),
        `import fs from 'node:fs';
         import { test, expect } from 'edge:test';
         import { factor } from './math.mjs';
         test('math uses factor and fixture', () => {
           expect(factor() * 5).toBe(10);
           expect(fs.readFileSync('fixture.txt', 'utf8')).toBe('SERVER_ORIGINAL_DATA');
         });\n`
      );
      fs.writeFileSync(
        path.join(serverDir, 'strings.test.mjs'),
        `import { test, expect } from 'edge:test';
         import { tag } from './strings.mjs';
         test('strings tag', () => expect(tag()).toBe('server-v1'));\n`
      );

      // Copy into separate local "laptop" git repo (clientDir) and commit baseline
      for (const name of ['math.mjs', 'strings.mjs', 'fixture.txt', 'math.test.mjs', 'strings.test.mjs']) {
        fs.copyFileSync(path.join(serverDir, name), path.join(clientDir, name));
      }
      execFileSync('git', ['init'], { cwd: clientDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: clientDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: clientDir, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: clientDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'baseline'], { cwd: clientDir, stdio: 'ignore' });

      // Boot remote warm daemon on serverDir and warm its reverse-dependency graph
      const token = 'remote-offload-token-123';
      const serverCfg = await loadConfig({
        rootDir: serverDir,
        isolates: 2,
        daemonHost: '127.0.0.1',
        daemonPort: 0,
        daemonToken: token,
      });
      daemon = await startDaemon(serverCfg, { warmupTargets: ['.'] });
      const remoteUrl = `http://127.0.0.1:${daemon.listeningAddress.port}`;

      // Laptop Edit 1: break math.mjs locally (uncommitted!) -> remote incremental run catches ONLY math.test.mjs!
      fs.writeFileSync(path.join(clientDir, 'math.mjs'), `export const factor = () => 99;\n`);
      const clientCfg = await loadConfig({
        rootDir: clientDir,
        daemonUrl: remoteUrl,
        daemonToken: token,
      });
      const offloadFail = await runViaDaemon(clientCfg, { targets: [], changed: true });
      assert.equal(offloadFail.ok, false);
      assert.equal(offloadFail.daemon.incremental, true);
      assert.equal(offloadFail.summary.totalFiles, 1, 'Only math.test.mjs should be impacted');
      assert.equal(path.basename(offloadFail.files[0].relPath), 'math.test.mjs');
      assert.equal(offloadFail.daemon.remoteOverlay.files, 1);

      // Laptop Edit 2: update math.mjs + fixture.txt + math.test.mjs AND create brand-new helper + brand-new test!
      fs.writeFileSync(path.join(clientDir, 'math.mjs'), `export const factor = () => 3;\n`);
      fs.writeFileSync(path.join(clientDir, 'fixture.txt'), `LAPTOP_UNCOMMITTED_DATA`);
      fs.writeFileSync(
        path.join(clientDir, 'math.test.mjs'),
        `import fs from 'node:fs';
         import { test, expect } from 'edge:test';
         import { factor } from './math.mjs';
         test('math uses updated overlay factor and overlaid fixture', () => {
           expect(factor() * 5).toBe(15);
           expect(fs.readFileSync('fixture.txt', 'utf8')).toBe('LAPTOP_UNCOMMITTED_DATA');
         });\n`
      );
      fs.writeFileSync(path.join(clientDir, 'brand-new-helper.mjs'), `export const greet = (n) => 'hello ' + n;\n`);
      fs.writeFileSync(
        path.join(clientDir, 'brand-new.test.mjs'),
        `import { test, expect } from 'edge:test';
         import { greet } from './brand-new-helper.mjs';
         test('runs brand-new uncommitted remote test file', () => {
           expect(greet('edge')).toBe('hello edge');
         });\n`
      );

      // Run via real CLI `edge-test client --remote ...` with EDGE_TEST_TOKEN in env!
      const { stdout: cliOut } = await execFileAsync(
        process.execPath,
        [BIN, 'client', '--remote', remoteUrl, '--root', clientDir, '--changed', '--reporter', 'json'],
        {
          encoding: 'utf8',
          env: { ...process.env, EDGE_TEST_TOKEN: token },
        }
      );
      const parsed = JSON.parse(cliOut);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.summary.passedFiles, 2, 'Both math.test.mjs and brand-new.test.mjs should pass');
      assert.equal(parsed.summary.passedTests, 2);
      assert.equal(parsed.daemon.remoteOverlay.files, 5);

      // CRITICAL INVARIANT: Remote server disk was NEVER mutated!
      assert.equal(fs.readFileSync(path.join(serverDir, 'math.mjs'), 'utf8'), 'export const factor = () => 2;\n');
      assert.equal(fs.readFileSync(path.join(serverDir, 'fixture.txt'), 'utf8'), 'SERVER_ORIGINAL_DATA');
      assert.equal(fs.existsSync(path.join(serverDir, 'brand-new-helper.mjs')), false);
      assert.equal(fs.existsSync(path.join(serverDir, 'brand-new.test.mjs')), false);

      // Subsequent clean run on serverDir still passes with original server files (zero cache pollution!)
      const cleanServerRun = await runViaDaemon(
        { ...serverCfg, daemonUrl: remoteUrl, daemonToken: token },
        { targets: ['.'], full: true },
        { syncOverlay: false }
      );
      assert.equal(cleanServerRun.ok, true);
      assert.equal(cleanServerRun.summary.passedFiles, 2);
    } finally {
      if (daemon) await daemon.close();
      fs.rmSync(serverDir, { recursive: true, force: true });
      fs.rmSync(clientDir, { recursive: true, force: true });
    }
  });

  test('produces valid escaped JUnit XML via API and CLI (--reporter junit)', async () => {
    const dir = makeTempDir('junit');
    try {
      fs.writeFileSync(
        path.join(dir, 'sample.test.mjs'),
        `import { test, expect } from 'edge:test';
         test('passes with <xml> & "quotes"', () => expect(true).toBe(true));
         test.skip('skipped case', () => {});
         test('fails with CDATA ]]> edge case', () => { throw new Error('boom ]]> <tag>'); });\n`
      );

      const res = await runTests([dir], { rootDir: dir, isolates: 1 });
      const xml = formatJunitReport(res);
      assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
      assert.match(xml, /<testsuites name="edge-test" tests="3" failures="1" errors="0" skipped="1"/);
      assert.match(xml, /&lt;xml&gt; &amp; &quot;quotes&quot;/);
      assert.match(xml, /<skipped message="skipped"\/>/);
      assert.match(xml, /<failure message="boom \]\]&gt; &lt;tag&gt;"/);
      assert.ok(xml.includes(']]]]><![CDATA[>'), 'CDATA closing sequence must be escaped');

      // Also verify --report-file writes XML cleanly via CLI
      const xmlPath = path.join(dir, 'reports', 'junit.xml');
      let exitCode = 0;
      try {
        execFileSync(
          process.execPath,
          [BIN, dir, '--root', dir, '--isolates', '1', '--reporter', 'junit', '--report-file', xmlPath],
          { encoding: 'utf8', stdio: 'pipe' }
        );
      } catch (err) {
        exitCode = err.status;
      }
      assert.equal(exitCode, 1, 'CLI should exit 1 when suite has a failure');
      assert.equal(fs.existsSync(xmlPath), true);
      assert.match(fs.readFileSync(xmlPath, 'utf8'), /<\/testsuites>/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
