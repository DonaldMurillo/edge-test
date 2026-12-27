import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseLcovReport,
  mergeCoverageReports,
  checkCoverageThresholds,
  formatLcovReport,
  diagnoseProject,
  formatDoctorReport,
  resolveWatchImpactedFiles,
  runTests,
  startDaemon,
  runViaDaemon,
  getDaemonMetrics,
  loadConfig,
} from '../../src/index.mjs';

const BIN_PATH = fileURLToPath(new URL('../../bin/edge-test.mjs', import.meta.url));

function makeTmpRepo(prefix = 'edge-test-ucdw-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Unified Hybrid LCOV Coverage, Thresholds, Doctor/Explain & Hybrid Daemon/Watch', () => {
  test('parses LCOV and losslessly merges fast-lane + heavy-lane coverage into unified LCOV', () => {
    const tmp = makeTmpRepo();
    try {
      const fastLcov = [
        'TN:',
        'SF:src/shared.ts',
        'FN:1,branchA',
        'FN:5,branchB',
        'FNDA:2,branchA',
        'FNDA:0,branchB',
        'FNF:2',
        'FNH:1',
        'DA:1,2',
        'DA:2,2',
        'DA:5,0',
        'DA:6,0',
        'LF:4',
        'LH:2',
        'BRDA:2,0,0,2',
        'BRDA:2,0,1,0',
        'BRF:2',
        'BRH:1',
        'end_of_record',
        'TN:',
        'SF:src/fast-only.ts',
        'DA:1,1',
        'DA:2,1',
        'LF:2',
        'LH:2',
        'end_of_record',
      ].join('\n');

      const heavyLcov = [
        'TN:',
        `SF:${path.join(tmp, 'src/shared.ts')}`,
        'FN:1,branchA',
        'FN:5,branchB',
        'FNDA:0,branchA',
        'FNDA:3,branchB',
        'FNF:2',
        'FNH:1',
        'DA:1,0',
        'DA:2,0',
        'DA:5,3',
        'DA:6,3',
        'LF:4',
        'LH:2',
        'BRDA:2,0,0,0',
        'BRDA:2,0,1,3',
        'BRF:2',
        'BRH:1',
        'end_of_record',
        'TN:',
        'SF:src/heavy-only.ts',
        'DA:1,1',
        'DA:2,0',
        'LF:2',
        'LH:1',
        'end_of_record',
      ].join('\n');

      const fastCov = parseLcovReport(fastLcov, { rootDir: tmp, lane: 'fast' });
      const heavyCov = parseLcovReport(heavyLcov, { rootDir: tmp, lane: 'heavy:vitest' });
      const merged = mergeCoverageReports([fastCov, heavyCov], { rootDir: tmp });

      assert.deepEqual(merged.lanes, ['fast', 'heavy:vitest']);
      assert.equal(merged.files.length, 3);

      const shared = merged.files.find((f) => f.file === 'src/shared.ts');
      assert.equal(shared.lines.covered, 4);
      assert.equal(shared.lines.total, 4);
      assert.equal(shared.lines.pct, 100);
      assert.equal(shared.functions.covered, 2);
      assert.equal(shared.branches.covered, 2);
      assert.deepEqual(shared.uncoveredLines, []);

      // Total: 4/4 shared + 2/2 fast-only + 1/2 heavy-only = 7/8 = 87.5%
      assert.equal(merged.summary.lines.covered, 7);
      assert.equal(merged.summary.lines.total, 8);
      assert.equal(merged.summary.lines.pct, 87.5);

      const outLcov = formatLcovReport(merged);
      assert.match(outLcov, /SF:src\/shared\.ts/);
      assert.match(outLcov, /SF:src\/fast-only\.ts/);
      assert.match(outLcov, /SF:src\/heavy-only\.ts/);
      assert.match(outLcov, /DA:5,3/);

      const passGate = checkCoverageThresholds(merged, { lines: 85, functions: 90, branches: 90 });
      assert.equal(passGate.ok, true);
      assert.equal(passGate.failures.length, 0);

      const failGate = checkCoverageThresholds(merged, { lines: 95 });
      assert.equal(failGate.ok, false);
      assert.equal(failGate.failures.length, 1);
      assert.equal(failGate.failures[0].metric, 'lines');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('enforces --coverage-lines threshold end-to-end in runTests', async () => {
    const tmp = makeTmpRepo();
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, 'src/math.mjs'),
        `export function add(a, b) {\n  return a + b;\n}\nexport function unused(x) {\n  const y = x * 2;\n  const z = y + 3;\n  return z;\n}\n`
      );
      fs.writeFileSync(
        path.join(tmp, 'src/math.test.mjs'),
        `import { test, expect } from 'edge:test';\nimport { add } from './math.mjs';\ntest('adds', () => { expect(add(2, 3)).toBe(5); });\n`
      );

      const failRes = await runTests(['src/math.test.mjs'], {
        rootDir: tmp,
        isolates: 1,
        coverage: true,
        coverageThresholds: { lines: 99 },
      });
      assert.equal(failRes.summary.failedTests, 0);
      assert.equal(failRes.ok, false);
      assert.equal(failRes.coverageThresholds.ok, false);
      assert.equal(failRes.coverageThresholds.failures[0].metric, 'lines');

      const passRes = await runTests(['src/math.test.mjs'], {
        rootDir: tmp,
        isolates: 1,
        coverage: true,
        coverageThresholds: { lines: 10 },
      });
      assert.equal(passRes.ok, true);
      assert.equal(passRes.coverageThresholds.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('runs `edge-test doctor` and `--hybrid --explain` dry-run without executing tests', async () => {
    const tmp = makeTmpRepo();
    try {
      fs.writeFileSync(
        path.join(tmp, 'vitest.config.ts'),
        `export default { test: { environment: 'node', globals: true } };\n`
      );
      fs.writeFileSync(
        path.join(tmp, 'fast.test.mjs'),
        `import { test, expect } from 'edge:test';\nthrow new Error('doctor must NOT execute tests');\n`
      );
      fs.writeFileSync(
        path.join(tmp, 'macro.test.mjs'),
        `import is from 'is.macro';\nimport { test } from 'edge:test';\ntest('heavy', () => {});\n`
      );

      const report = await diagnoseProject([], { rootDir: tmp });
      assert.equal(report.ok, true);
      assert.deepEqual(report.autoConfig.sources, ['vitest.config.ts']);
      assert.equal(report.routing.totalFiles, 2);
      assert.equal(report.routing.fastFiles, 1);
      assert.equal(report.routing.heavyFiles, 1);
      assert.equal(report.routing.routingReasons['bundler:babel-macro'], 1);

      const formatted = formatDoctorReport(report, { explain: true });
      assert.match(formatted, /edge-test hybrid --explain/);
      assert.match(formatted, /\[FAST \].*fast\.test\.mjs/);
      assert.match(formatted, /\[HEAVY\].*macro\.test\.mjs.*bundler:babel-macro/);

      // Verify CLI `doctor --json` and `--hybrid --explain` exit 0 without running tests
      const jsonOut = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--root', tmp, '--json'], {
        encoding: 'utf8',
      });
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.routing.fastFiles, 1);
      assert.equal(parsed.routing.heavyFiles, 1);

      const explainOut = execFileSync(process.execPath, [BIN_PATH, '--root', tmp, '--hybrid', '--explain'], {
        encoding: 'utf8',
      });
      assert.match(explainOut, /Per-File Routing/);
      assert.match(explainOut, /bundler:babel-macro/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('tracks both fast-lane and heavy-lane reverse deps in warm daemon & watch incremental mode', async () => {
    const tmp = makeTmpRepo();
    let daemon = null;
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/fast-lib.mjs'), `export const val = () => 10;\n`);
      fs.writeFileSync(path.join(tmp, 'src/heavy-lib.mjs'), `export const heavyVal = () => 20;\n`);

      fs.writeFileSync(
        path.join(tmp, 'src/fast.test.mjs'),
        `import { test, expect } from 'edge:test';\nimport { val } from './fast-lib.mjs';\ntest('fast', () => { expect(val()).toBe(10); });\n`
      );
      fs.writeFileSync(
        path.join(tmp, 'src/heavy.test.mjs'),
        `// @edge-lane heavy\nimport test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { heavyVal } from './heavy-lib.mjs';\ntest('heavy', () => { assert.equal(heavyVal(), 20); });\n`
      );

      const config = await loadConfig({
        rootDir: tmp,
        isolates: 1,
        hybrid: true,
        heavyRunner: 'node',
        daemonPort: 0,
      });
      daemon = await startDaemon(config);
      const clientConfig = { ...config, daemonPort: daemon.listeningAddress.port };

      // Initial full hybrid run populates BOTH fast and heavy reverse-dependency graphs
      const initial = await runViaDaemon(clientConfig, { targets: ['src'], full: true, hybrid: true });
      assert.equal(initial.ok, true);
      assert.equal(initial.hybrid.fastFiles, 1);
      assert.equal(initial.hybrid.heavyFiles, 1);

      // Edit fast-lib.mjs -> incremental daemon run executes ONLY fast.test.mjs (heavyFiles === 0!)
      fs.writeFileSync(path.join(tmp, 'src/fast-lib.mjs'), `export const val = () => 10;\n// edited\n`);
      const fastInc = await runViaDaemon(clientConfig, {
        changedFiles: ['src/fast-lib.mjs'],
        hybrid: true,
      });
      assert.equal(fastInc.ok, true);
      assert.equal(fastInc.daemon.incremental, true);
      assert.equal(fastInc.hybrid.fastFiles, 1);
      assert.equal(fastInc.hybrid.heavyFiles, 0);

      // Watch planner resolves heavy.test.mjs when heavy-lib.mjs changes!
      const heavyPlan = resolveWatchImpactedFiles(daemon.runner, [path.join(tmp, 'src/heavy-lib.mjs')], ['src']);
      assert.equal(heavyPlan.mode, 'incremental');
      assert.equal(heavyPlan.targets.length, 1);
      assert.ok(heavyPlan.targets[0].endsWith('heavy.test.mjs'));

      // Verify daemon streams full serialized LCOV (`DA:` hits), enforces coverageThresholds over HTTP,
      // and exposes fast/heavy file counters in Prometheus /metrics.
      const covRun = await runViaDaemon(clientConfig, {
        targets: ['src/fast.test.mjs'],
        full: true,
        hybrid: false,
        coverage: true,
        coverageThresholds: { lines: 10 },
      });
      assert.equal(covRun.ok, true);
      assert.equal(typeof covRun.lcov, 'string');
      assert.match(covRun.lcov, /SF:src\/fast-lib\.mjs/);
      assert.match(covRun.lcov, /DA:1,\d+/);

      const metrics = await getDaemonMetrics(clientConfig);
      assert.match(metrics, /edge_test_fast_files_executed_total [1-9]/);
      assert.match(metrics, /edge_test_heavy_files_executed_total [1-9]/);
    } finally {
      if (daemon) await daemon.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('auto-scales DOM+coverage budgets unless explicitly overridden and excludes Playwright E2E dir', async () => {
    const tmp = makeTmpRepo();
    try {
      fs.mkdirSync(path.join(tmp, 'e2e'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'playwright.config.ts'), `export default { testDir: './e2e' };\n`);
      fs.writeFileSync(path.join(tmp, 'e2e/app.spec.ts'), `import { test } from '@playwright/test';\n`);
      fs.writeFileSync(path.join(tmp, 'unit.test.mjs'), `import { test, expect } from 'edge:test';\ntest('ok', () => expect(1).toBe(1));\n`);

      const report = await diagnoseProject([], { rootDir: tmp });
      assert.equal(report.routing.totalFiles, 1);
      assert.equal(report.files[0].relPath, 'unit.test.mjs');

      const autoDomCov = await loadConfig({ rootDir: tmp, environment: 'jsdom', coverage: true });
      assert.ok(autoDomCov.memoryLimitMb >= 256);
      assert.ok(autoDomCov.cpuLimitMs >= 5000);

      const explicitOverride = await loadConfig({
        rootDir: tmp,
        environment: 'jsdom',
        coverage: true,
        memoryLimitMb: 96,
        cpuLimitMs: 400,
      });
      assert.equal(explicitOverride.memoryLimitMb, 96);
      assert.equal(explicitOverride.cpuLimitMs, 400);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
