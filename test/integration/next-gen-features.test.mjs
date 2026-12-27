import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  runTests,
  parseUnifiedDiffChangedLines,
  computeDiffCoverage,
  parseLcovReport,
  EdgeMcpServer,
  discoverWorkspaces,
  resolveAffectedWorkspaces,
  runWorkspaceSuite,
} from '../../src/index.mjs';

const BIN_PATH = fileURLToPath(new URL('../../bin/edge-test.mjs', import.meta.url));

function makeTmp(prefix = 'edge-test-nextgen-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Next-Gen Capabilities: Hoisted Mocks, Mutable ESM spyOn, Snapshots, Diff Cov, Flake Hunt, MCP & Workspaces', () => {
  test('supports hoisted vi.mock factory (incl. importOriginal), mutable ESM namespace spyOn, and -u .snap writing', async () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(
        path.join(tmp, 'dep.mjs'),
        `export function secret() { return 'real'; }\nexport function keep() { return 'kept'; }\n`
      );
      fs.writeFileSync(
        path.join(tmp, 'math.mjs'),
        `export function compute(x) { return x * 2; }\n`
      );

      fs.writeFileSync(
        path.join(tmp, 'parity.test.mjs'),
        `import { describe, test, expect, vi } from 'edge:test';
import { secret, keep } from './dep.mjs';
import * as math from './math.mjs';

vi.mock('./dep.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, secret: () => 'mocked-by-hoisted-factory' };
});

describe('Engine Parity', () => {
  test('hoists vi.mock factory with importOriginal before static ESM import', () => {
    expect(secret()).toBe('mocked-by-hoisted-factory');
    expect(keep()).toBe('kept');
  });

  test('allows vi.spyOn on native ESM namespace import and restores cleanly', () => {
    expect(math.compute(5)).toBe(10);
    const spy = vi.spyOn(math, 'compute').mockReturnValue(777);
    expect(math.compute(5)).toBe(777);
    expect(spy).toHaveBeenCalledWith(5);
    spy.mockRestore();
    expect(math.compute(5)).toBe(10);
  });

  test('writes and verifies .snap files with property matchers', () => {
    expect({ id: 42, label: 'edge-test' }).toMatchSnapshot({ id: expect.any(Number) });
  });
});
`
      );

      // 1. First run WITHOUT -u should fail ONLY the missing snapshot test (mocks & spyOn pass!)
      const first = await runTests(['parity.test.mjs'], { rootDir: tmp, isolates: 1 });
      assert.equal(first.ok, false);
      assert.equal(first.summary.passedTests, 2);
      assert.equal(first.summary.failedTests, 1);

      // 2. Run WITH updateSnapshots (-u) writes __snapshots__/parity.test.mjs.snap and passes all 3
      const updated = await runTests(['parity.test.mjs'], {
        rootDir: tmp,
        isolates: 1,
        updateSnapshots: true,
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.summary.passedTests, 3);
      const snapFile = path.join(tmp, '__snapshots__', 'parity.test.mjs.snap');
      assert.ok(fs.existsSync(snapFile));
      const snapContent = fs.readFileSync(snapFile, 'utf8');
      assert.match(snapContent, /label.*edge-test/);

      // 3. Subsequent run WITHOUT -u verifies cleanly against the written .snap file
      const verified = await runTests(['parity.test.mjs'], { rootDir: tmp, isolates: 1 });
      assert.equal(verified.ok, true);
      assert.equal(verified.summary.passedTests, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('computes PR diff coverage on changed lines only and enforces threshold', () => {
    const tmp = makeTmp();
    try {
      const diffText = [
        'diff --git a/src/billing.ts b/src/billing.ts',
        '--- a/src/billing.ts',
        '+++ b/src/billing.ts',
        '@@ -10,0 +11,3 @@',
        '+export function newDiscount(x: number) {',
        '+  return x > 100 ? x * 0.9 : x;',
        '+}',
      ].join('\n');

      const changed = parseUnifiedDiffChangedLines(diffText);
      assert.deepEqual(Array.from(changed.get('src/billing.ts')), [11, 12, 13]);

      // Legacy lines 1..10 are mostly uncovered (30%), while new PR lines 11..12 are covered and 13 is uncovered (66.7%)
      const lcov = [
        'TN:',
        'SF:src/billing.ts',
        'DA:1,0',
        'DA:2,0',
        'DA:3,1',
        'DA:11,1',
        'DA:12,1',
        'DA:13,0',
        'LF:6',
        'LH:3',
        'end_of_record',
      ].join('\n');

      const cov = parseLcovReport(lcov, { rootDir: tmp });
      const failDiff = computeDiffCoverage(cov, changed, { threshold: 90, since: 'origin/main' });
      assert.equal(failDiff.ok, false);
      assert.equal(failDiff.summary.lines.covered, 2);
      assert.equal(failDiff.summary.lines.total, 3);
      assert.deepEqual(failDiff.files[0].uncoveredLines, ['13']);

      const passDiff = computeDiffCoverage(cov, changed, { threshold: 60, since: 'origin/main' });
      assert.equal(passDiff.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('detects intermittent flaky tests in sub-second --flake-hunt iterations', async () => {
    const tmp = makeTmp();
    try {
      const counterFile = path.join(tmp, '.flake-counter');
      fs.writeFileSync(counterFile, '0');

      fs.writeFileSync(
        path.join(tmp, 'flaky.test.mjs'),
        `import { test, expect } from 'edge:test';
import fs from 'node:fs';

test('stable test', () => {
  expect(1 + 1).toBe(2);
});

test('intermittently flaky test', () => {
  const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
  // Fail on odd iterations only
  expect(n % 2).toBe(0);
});
`
      );

      // Use fsMode: 'passthrough' here ONLY so the synthetic test can simulate an external flaky counter
      const res = await runTests(['flaky.test.mjs'], {
        rootDir: tmp,
        isolates: 1,
        fsMode: 'passthrough',
        flakeHunt: 6,
      });

      assert.equal(res.ok, false);
      assert.equal(res.flakeHunt.iterations, 6);
      assert.equal(res.flakeHunt.stablePasses, 1);
      assert.equal(res.flakeHunt.flakyCount, 1);
      assert.equal(res.flakeHunt.flakyTests[0].fullName, 'intermittently flaky test');
      assert.equal(res.flakeHunt.flakyTests[0].passed, 3);
      assert.equal(res.flakeHunt.flakyTests[0].failed, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('serves MCP tools (diagnose, impacted, speculative CoW edit, uncovered lines) and works over stdio', async () => {
    const tmp = makeTmp();
    const mcp = new EdgeMcpServer({ rootDir: tmp, isolates: 1 });
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      const origLib = `export function double(n) {\n  return n * 2;\n}\nexport function neverCalled(n) {\n  return n + 100;\n}\n`;
      fs.writeFileSync(path.join(tmp, 'src/lib.mjs'), origLib);
      fs.writeFileSync(
        path.join(tmp, 'src/lib.test.mjs'),
        `import { test, expect } from 'edge:test';\nimport { double } from './lib.mjs';\ntest('doubles', () => expect(double(4)).toBe(8));\n`
      );

      const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.equal(init.result.serverInfo.name, 'edge-test');

      const tools = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.equal(tools.result.tools.length, 5);

      const diag = await mcp.callTool('diagnose_project', {});
      assert.equal(diag.ok, true);
      assert.equal(diag.routing.totalFiles, 1);

      // Warm catalog via run_tests
      const run1 = await mcp.callTool('run_tests', { targets: ['src'] });
      assert.equal(run1.ok, true);
      assert.equal(run1.summary.passedTests, 1);

      // Speculative CoW edit with a BUG fails in-memory while leaving disk untouched!
      const badSpec = await mcp.callTool('test_speculative_edit', {
        files: { 'src/lib.mjs': `export function double(n) { return n * 3; }\n` },
      });
      assert.equal(badSpec.ok, false);
      assert.equal(badSpec.speculativeOverlay.diskUntouched, true);
      assert.equal(fs.readFileSync(path.join(tmp, 'src/lib.mjs'), 'utf8'), origLib);

      // Speculative CoW edit with a valid implementation passes in-memory!
      const goodSpec = await mcp.callTool('test_speculative_edit', {
        files: { 'src/lib.mjs': `export function double(n) { return n + n; }\n` },
      });
      assert.equal(goodSpec.ok, true);

      // get_uncovered_lines reports exact uncovered line in neverCalled
      const cov = await mcp.callTool('get_uncovered_lines', { targets: ['src'] });
      assert.equal(cov.ok, true);
      assert.ok(cov.uncoveredByFile.some((f) => f.file === 'src/lib.mjs' && f.uncoveredLines.length > 0));

      // Verify real CLI `edge-test mcp` stdio JSON-RPC handshake
      const stdioResp = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN_PATH, 'mcp', '--root', tmp, '--isolates', '1'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => {
          out += d.toString('utf8');
          if (out.includes('\n')) {
            child.kill();
            resolve(JSON.parse(out.trim().split('\n')[0]));
          }
        });
        child.on('error', reject);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: {} }) + '\n');
      });
      assert.equal(stdioResp.id, 99);
      assert.equal(stdioResp.result.serverInfo.name, 'edge-test');
    } finally {
      await mcp.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('discovers pnpm monorepo workspaces, resolves transitive --affected graph, and runs in 1 shared pool', async () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'pnpm-workspace.yaml'), `packages:\n  - 'packages/*'\n`);

      // packages/core
      fs.mkdirSync(path.join(tmp, 'packages/core/src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'packages/core/package.json'), JSON.stringify({ name: '@mono/core', type: 'module' }));
      fs.writeFileSync(path.join(tmp, 'packages/core/src/index.js'), `export const add = (a, b) => a + b;\n`);
      fs.writeFileSync(
        path.join(tmp, 'packages/core/src/core.test.js'),
        `import { test, expect } from 'edge:test';\nimport { add } from './index.js';\ntest('core add', () => expect(add(2, 3)).toBe(5));\n`
      );

      // packages/app depends on @mono/core
      fs.mkdirSync(path.join(tmp, 'packages/app/src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'packages/app/package.json'),
        JSON.stringify({ name: '@mono/app', type: 'module', dependencies: { '@mono/core': 'workspace:*' } })
      );
      fs.writeFileSync(
        path.join(tmp, 'packages/app/src/app.test.js'),
        `import { test, expect } from 'edge:test';\nimport { add } from '@mono/core';\ntest('app uses core', () => expect(add(10, 5)).toBe(15));\n`
      );

      // packages/unrelated has no dependency on core
      fs.mkdirSync(path.join(tmp, 'packages/unrelated/src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'packages/unrelated/package.json'), JSON.stringify({ name: '@mono/unrelated', type: 'module' }));
      fs.writeFileSync(
        path.join(tmp, 'packages/unrelated/src/u.test.js'),
        `import { test, expect } from 'edge:test';\ntest('unrelated', () => expect(true).toBe(true));\n`
      );

      const ws = discoverWorkspaces(tmp);
      assert.equal(ws.source, 'pnpm-workspace.yaml');
      assert.equal(ws.packages.length, 3);
      const corePkg = ws.packages.find((p) => p.name === '@mono/core');
      assert.deepEqual(corePkg.dependents, ['@mono/app']);

      // Editing core affects core + app, NOT unrelated!
      const affected = resolveAffectedWorkspaces(ws, { changedFiles: ['packages/core/src/index.js'] });
      assert.deepEqual(
        affected.affected.map((p) => p.name).sort(),
        ['@mono/app', '@mono/core']
      );

      // Run affected packages inside ONE shared warm V8 Isolate pool
      const runRes = await runWorkspaceSuite([], {
        rootDir: tmp,
        isolates: 1,
        affected: true,
        changedFiles: ['packages/core/src/index.js'],
      });
      assert.equal(runRes.ok, true);
      assert.equal(runRes.workspaces.selectedPackages, 2);
      assert.equal(runRes.workspaces.totalPackages, 3);
      assert.equal(runRes.summary.passedTests, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
