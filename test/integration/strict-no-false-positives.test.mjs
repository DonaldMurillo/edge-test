import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runTests,
  checkCoverageThresholds,
  EdgeMcpServer,
} from '../../src/index.mjs';

function makeTmp(prefix = 'edge-test-strict-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Strict Engine Hardening: Zero False-Positive Guarantees', () => {
  test('enforces expect.assertions(n) and expect.hasAssertions() strictly', async () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(
        path.join(tmp, 'assertions.test.mjs'),
        `import { test, expect } from 'edge:test';

test('fails when expect.assertions(2) only executes 1', () => {
  expect.assertions(2);
  expect(1).toBe(1);
});

test('fails when expect.hasAssertions() executes 0 (swallowed catch)', async () => {
  expect.hasAssertions();
  try {
    await Promise.resolve('did-not-throw');
  } catch (err) {
    expect(err).toBeDefined();
  }
});

test('passes when expect.assertions(2) executes exact count', async () => {
  expect.assertions(2);
  expect(1 + 1).toBe(2);
  await expect(Promise.resolve('ok')).resolves.toBe('ok');
});
`
      );

      const res = await runTests(['assertions.test.mjs'], { rootDir: tmp, isolates: 1 });
      assert.equal(res.ok, false);
      const tests = res.files[0].tests;
      assert.equal(tests[0].status, 'failed');
      assert.match(tests[0].error.message, /Expected 2 assertions.*received 1/);
      assert.equal(tests[1].status, 'failed');
      assert.match(tests[1].error.message, /Expected at least one assertion/);
      assert.equal(tests[2].status, 'passed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('fails tests that produce unhandled promise rejections or unawaited expect().resolves failures', async () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(
        path.join(tmp, 'unhandled.test.mjs'),
        `import { test, expect } from 'edge:test';

test('catches fire-and-forget unhandled rejection', async () => {
  Promise.reject(new Error('silent-async-crash'));
  expect(true).toBe(true);
});

test('catches forgotten await on failing expect().resolves', () => {
  expect(Promise.resolve(1)).resolves.toBe(999);
});

test('passes when rejection is genuinely handled', async () => {
  await expect(Promise.reject(new Error('expected'))).rejects.toThrow('expected');
});
`
      );

      const res = await runTests(['unhandled.test.mjs'], { rootDir: tmp, isolates: 1 });
      assert.equal(res.ok, false);
      const tests = res.files[0].tests;
      assert.equal(tests[0].status, 'failed');
      assert.match(tests[0].error.message, /Unhandled Promise Rejection.*silent-async-crash/);
      assert.equal(tests[1].status, 'failed');
      assert.match(tests[1].error.message, /Unhandled Promise Rejection/);
      assert.equal(tests[2].status, 'passed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('rejects false-passing .rejects.not on resolved promises, .resolves.toThrow on rejections, and lossy snapshots', async () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(
        path.join(tmp, 'strict-matchers.test.mjs'),
        `import { test, expect } from 'edge:test';

test('rejects.not MUST fail when promise actually resolves', async () => {
  await expect(Promise.resolve(42)).rejects.not.toBe(42);
});

test('resolves.toThrow MUST fail when promise rejects', async () => {
  await expect(Promise.reject(new Error('boom'))).resolves.toThrow();
});

test('inline snapshot MUST NOT collapse internal whitespace or quotes', () => {
  expect({ text: 'hello   world' }).toMatchInlineSnapshot(\`
    {
      "text": "hello world",
    }
  \`);
});
`
      );

      const res = await runTests(['strict-matchers.test.mjs'], { rootDir: tmp, isolates: 1 });
      assert.equal(res.ok, false);
      assert.equal(res.summary.passedTests, 0);
      assert.equal(res.summary.failedTests, 3);
      assert.match(res.files[0].tests[0].error.message, /Expected promise to reject, but it resolved/);
      assert.match(res.files[0].tests[1].error.message, /Expected promise to resolve, but it rejected/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('rejects spyOn typos on missing or non-function properties and never hoists commented-out vi.mock', async () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'real-dep.mjs'), `export const tag = () => 'REAL';\n`);
      fs.writeFileSync(
        path.join(tmp, 'strict-mocks.test.mjs'),
        `import { test, expect, vi } from 'edge:test';
import { tag } from './real-dep.mjs';

// vi.mock('./real-dep.mjs', () => ({ tag: () => 'FAKE_FROM_COMMENT' }));
/* vi.mock('./real-dep.mjs', () => ({ tag: () => 'FAKE_FROM_BLOCK_COMMENT' })); */

test('commented-out vi.mock MUST NOT override real module', () => {
  expect(tag()).toBe('REAL');
});

test('spyOn throws on missing property typo', () => {
  const svc = { fetchUser() { return 1; } };
  expect(() => vi.spyOn(svc, 'fetchUsr')).toThrow(/does not exist/);
});

test('spyOn throws on non-function property', () => {
  const cfg = { port: 8080 };
  expect(() => vi.spyOn(cfg, 'port')).toThrow(/not a function/);
});
`
      );

      const res = await runTests(['strict-mocks.test.mjs'], { rootDir: tmp, isolates: 1 });
      assert.equal(res.ok, true);
      assert.equal(res.summary.passedTests, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('fails empty 0-test files by default, enforces forbidOnly, and refuses to pass 0/0 coverage thresholds', async () => {
    const tmp = makeTmp();
    try {
      fs.writeFileSync(path.join(tmp, 'empty.test.mjs'), `const x = 1 + 1;\n`);
      fs.writeFileSync(
        path.join(tmp, 'only.test.mjs'),
        `import { test, expect } from 'edge:test';\ntest.only('focused', () => expect(1).toBe(1));\ntest('skipped', () => expect(1).toBe(2));\n`
      );

      const emptyFail = await runTests(['empty.test.mjs'], { rootDir: tmp, isolates: 1 });
      assert.equal(emptyFail.ok, false);
      assert.match(emptyFail.files[0].fileError.message, /ERR_EDGE_NO_TESTS/);

      const emptyAllowed = await runTests(['empty.test.mjs'], {
        rootDir: tmp,
        isolates: 1,
        passWithNoTests: true,
      });
      assert.equal(emptyAllowed.ok, true);

      const onlyFail = await runTests(['only.test.mjs'], {
        rootDir: tmp,
        isolates: 1,
        forbidOnly: true,
      });
      assert.equal(onlyFail.ok, false);
      assert.match(onlyFail.files[0].fileError.message, /ERR_EDGE_FORBID_ONLY/);

      // 0/0 empty coverage MUST NOT pass an 80% threshold
      const emptyCovGate = checkCoverageThresholds(
        {
          summary: {
            files: 0,
            lines: { total: 0, covered: 0, pct: 100 },
            functions: { total: 0, covered: 0, pct: 100 },
            branches: { total: 0, covered: 0, pct: 100 },
          },
          files: [],
        },
        { lines: 80 }
      );
      assert.equal(emptyCovGate.ok, false);
      assert.match(emptyCovGate.failures[0].message, /0 measurable lines collected/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('catches real timer race condition with --flake-hunt --flake-jitter and warns on 0-test MCP impacted runs', async () => {
    const tmp = makeTmp();
    const mcp = new EdgeMcpServer({ rootDir: tmp, isolates: 1 });
    try {
      fs.writeFileSync(path.join(tmp, 'covered.mjs'), `export const ok = () => true;\n`);
      fs.writeFileSync(path.join(tmp, 'untested.mjs'), `export const dead = () => false;\n`);
      fs.writeFileSync(
        path.join(tmp, 'covered.test.mjs'),
        `import { test, expect } from 'edge:test';\nimport { ok } from './covered.mjs';\ntest('ok', () => expect(ok()).toBe(true));\n`
      );
      fs.writeFileSync(
        path.join(tmp, 'race.test.mjs'),
        `import { test, expect } from 'edge:test';

test('racy timer order bug exposed by flakeJitterMs', async () => {
  const order = [];
  await Promise.all([
    new Promise((r) => setTimeout(() => { order.push('A'); r(); }, 5)),
    new Promise((r) => setTimeout(() => { order.push('B'); r(); }, 8)),
  ]);
  // Assumes A always beats B by 3ms — flakeJitterMs=30 flips this race!
  expect(order[0]).toBe('A');
});
`
      );

      // Run 12 iterations with 35ms timer jitter -> MUST catch the race!
      const raceRes = await runTests(['race.test.mjs'], {
        rootDir: tmp,
        isolates: 1,
        flakeHunt: 12,
        flakeJitterMs: 35,
      });
      assert.equal(raceRes.ok, false);
      assert.ok(raceRes.flakeHunt.flakyCount > 0 || raceRes.flakeHunt.consistentFailCount > 0);

      // MCP run_impacted_tests on an untested source file MUST report testsExecuted: false + warning
      await mcp.callTool('run_tests', { targets: ['covered.test.mjs'] });
      const imp = await mcp.callTool('run_impacted_tests', { changedFiles: ['untested.mjs'] });
      assert.equal(imp.testsExecuted, false);
      assert.match(imp.warning, /0 tests executed/);
    } finally {
      await mcp.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
