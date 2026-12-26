import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runTests, createEdgeRunner, ERROR_CODES } from '../../src/index.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '../..');
const CLI_BIN = path.join(ROOT_DIR, 'bin/edge-test.mjs');

function makeTempSuite(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-test-adv-'));
  for (const [name, content] of Object.entries(files)) {
    const abs = path.join(dir, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

describe('Adversarial Resilience: Watchdog, OOM Recovery, CPU vs Wall Accounting', () => {
  it('preemptively kills sync infinite loop (while(true){}) via SAB Watchdog and auto-respawns isolate', async () => {
    const dir = makeTempSuite({
      '01-healthy.test.mjs': `
        import { test, expect } from 'edge:test';
        test('healthy before', () => { expect(1 + 1).toBe(2); });
      `,
      '02-infinite-loop.test.mjs': `
        // @edge-cpu-limit 120
        import { test } from 'edge:test';
        test('burns CPU forever in sync loop', () => {
          while (true) {}
        });
      `,
      '03-healthy-after.test.mjs': `
        import { test, expect } from 'edge:test';
        test('healthy after respawn', () => { expect('recovered').toBe('recovered'); });
      `,
      '04-healthy-also.test.mjs': `
        import { test, expect } from 'edge:test';
        test('another healthy test', () => { expect([1, 2, 3]).toHaveLength(3); });
      `,
    });

    try {
      // Run with isolates=1 to GUARANTEE the same pool slot must evict & respawn cleanly!
      const res = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        diskCache: false,
      });

      assert.equal(res.ok, false);
      assert.equal(res.summary.passedFiles, 3, 'All 3 healthy files must pass even with 1 pool slot');
      assert.equal(res.summary.failedFiles, 1);

      const bad = res.files.find((f) => f.relPath.includes('02-infinite-loop'));
      assert.ok(bad.fileError, 'Infinite loop file must fail with fileError');
      assert.equal(bad.fileError.code, ERROR_CODES.CPU_LIMIT);
      assert.equal(bad.evicted, true);
      assert.equal(bad.evictionReason, 'cpu_limit');

      assert.ok(res.telemetry.isolates.evictionsByReason.cpu_limit >= 1);
      assert.ok(res.telemetry.isolates.coldBoots >= 2, 'Pool must have respawned replacement isolate');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('traps V8 heap OOM (ERR_WORKER_OUT_OF_MEMORY) without crashing host and recovers pool', async () => {
    const dir = makeTempSuite({
      'a-ok.test.mjs': `
        import { test, expect } from 'edge:test';
        test('ok 1', () => { expect(true).toBe(true); });
      `,
      'b-oom.test.mjs': `
        // @edge-memory-limit 24
        import { test } from 'edge:test';
        test('exhausts V8 heap ceiling', () => {
          const trash = [];
          while (true) {
            trash.push(new Array(20000).fill('oom-payload'));
          }
        });
      `,
      'c-ok.test.mjs': `
        import { test, expect } from 'edge:test';
        test('ok 2', () => { expect(40 + 2).toBe(42); });
      `,
    });

    try {
      const res = await runTests([dir], {
        rootDir: dir,
        isolates: 2,
        diskCache: false,
      });

      assert.equal(res.ok, false);
      assert.equal(res.summary.passedFiles, 2);
      assert.equal(res.summary.failedFiles, 1);

      const oomFile = res.files.find((f) => f.relPath.includes('b-oom'));
      assert.ok(oomFile.fileError);
      assert.equal(oomFile.fileError.code, ERROR_CODES.MEMORY_LIMIT);
      assert.equal(oomFile.evicted, true);
      assert.ok(
        oomFile.evictionReason === 'oom' || oomFile.evictionReason === 'memory_limit',
        `Expected oom/memory_limit eviction, got ${oomFile.evictionReason}`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('distinguishes Active CPU burn from async I/O wait (Cloudflare Workers CPU vs Wall model)', async () => {
    const dir = makeTempSuite({
      'cpu-vs-wall.test.mjs': `
        import { test, expect } from 'edge:test';

        // Sleeps 140ms wall time while using <5ms active CPU -> MUST PASS under 50ms CPU limit!
        test('async I/O wait stays under active CPU limit', { cpuLimitMs: 50, timeoutMs: 2000 }, async () => {
          await new Promise((r) => setTimeout(r, 140));
          expect(true).toBe(true);
        });

        // Yields periodically while burning >90ms active CPU -> MUST FAIL under 35ms CPU limit!
        test('yielding CPU burn exceeds active CPU limit', { cpuLimitMs: 35, timeoutMs: 2000 }, async () => {
          for (let round = 0; round < 10; round++) {
            const start = process.hrtime.bigint();
            while (Number(process.hrtime.bigint() - start) < 12_000_000) {
              Math.sqrt(12345.6789);
            }
            await Promise.resolve();
          }
        });
      `,
    });

    try {
      const res = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        diskCache: false,
      });

      const tests = res.files[0].tests;
      const ioTest = tests.find((t) => t.name.includes('async I/O wait'));
      const burnTest = tests.find((t) => t.name.includes('yielding CPU burn'));

      assert.equal(ioTest.status, 'passed', 'I/O sleep should NOT trip active CPU budget');
      assert.ok(ioTest.wallTimeUs / 1000 >= 120, 'Wall time should reflect ~140ms sleep');
      assert.ok(ioTest.cpuTimeUs / 1000 < 50, 'Active CPU time should stay well below 50ms');

      assert.equal(burnTest.status, 'failed', 'Active CPU burn must trip ERR_EDGE_CPU_LIMIT');
      assert.equal(burnTest.error.code, ERROR_CODES.CPU_LIMIT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces async wall timeout, intercepts process.exit(), and enforces strictTimers', async () => {
    const dir = makeTempSuite({
      'guards.test.mjs': `
        import { test, expect } from 'edge:test';

        test('async infinite hang times out cleanly and aborts t.signal', { timeoutMs: 120 }, async (t) => {
          let aborted = false;
          t.signal.addEventListener('abort', () => { aborted = true; });
          await new Promise(() => {});
        });

        test('process.exit(42) is intercepted without killing isolate', () => {
          expect(() => process.exit(42)).toThrow('ERR_EDGE_PROCESS_EXIT');
        });

        test('strictTimers fails when interval is leaked', () => {
          setInterval(() => {}, 50);
          expect(1).toBe(1);
        });
      `,
    });

    try {
      const res = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        strictTimers: true,
        diskCache: false,
      });

      const tests = res.files[0].tests;
      assert.equal(tests[0].status, 'failed');
      assert.equal(tests[0].error.code, ERROR_CODES.WALL_TIMEOUT);

      assert.equal(tests[1].status, 'passed', 'process.exit interception should keep isolate alive');

      assert.equal(tests[2].status, 'failed');
      assert.equal(tests[2].error.code, ERROR_CODES.LEAKED_HANDLES);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guarantees zero cross-file state bleed even when running sequentially inside ONE warm V8 Isolate', async () => {
    const res = await runTests(
      [
        path.join(ROOT_DIR, 'test/isolation/global-pollution-a.test.mjs'),
        path.join(ROOT_DIR, 'test/isolation/global-pollution-b.test.mjs'),
      ],
      {
        rootDir: ROOT_DIR,
        isolates: 1,
        diskCache: false,
      }
    );

    assert.equal(res.ok, true, 'Both poisoner A and verifier B must pass on 1 shared warm V8 Isolate');
    assert.equal(res.files[0].isolateId, res.files[1].isolateId, 'Must execute inside the SAME V8 Isolate');
    assert.equal(
      fs.existsSync(path.join(ROOT_DIR, 'cow-poison-artifact.txt')),
      false,
      'CoW VFS artifact must NEVER touch real disk'
    );
  });

  it('achieves warm L1 V8 bytecode cache reuse across consecutive runs on persistent EdgeRunner', async () => {
    const runner = await createEdgeRunner({
      rootDir: ROOT_DIR,
      isolates: 1,
      diskCache: false,
      bytecodeCache: true,
    });
    try {
      const target = [path.join(ROOT_DIR, 'test/unit/vfs.test.mjs')];
      const run1 = await runner.run(target);
      const run2 = await runner.run(target);

      assert.equal(run1.ok, true);
      assert.equal(run2.ok, true);
      assert.ok(run2.telemetry.bytecodeCache.l1Hits > run1.telemetry.bytecodeCache.l1Hits, 'Run 2 must hit L1 V8 bytecode cache');
      assert.ok(run2.telemetry.contexts.avgBootUs < 10000, 'Warm context boot should stay sub-10ms');
      // Reverse dependency tracking for watch mode
      const impacted = runner.getImpactedTestFiles(path.join(ROOT_DIR, 'src/sandbox/vfs.mjs'));
      assert.ok(impacted.some((p) => p.endsWith('vfs.test.mjs')), 'Reverse dep graph must map vfs.mjs -> vfs.test.mjs');
    } finally {
      await runner.close();
    }
  });

  it('proactively recycles V8 isolates when maxContextsPerIsolate threshold is reached', async () => {
    const dir = makeTempSuite({
      'f1.test.mjs': `import { test, expect } from 'edge:test'; test('1', () => expect(1).toBe(1));`,
      'f2.test.mjs': `import { test, expect } from 'edge:test'; test('2', () => expect(2).toBe(2));`,
      'f3.test.mjs': `import { test, expect } from 'edge:test'; test('3', () => expect(3).toBe(3));`,
      'f4.test.mjs': `import { test, expect } from 'edge:test'; test('4', () => expect(4).toBe(4));`,
    });
    try {
      const res = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        maxContextsPerIsolate: 2,
        diskCache: false,
      });
      assert.equal(res.ok, true);
      assert.equal(res.summary.passedFiles, 4);
      assert.ok(
        (res.telemetry.isolates.evictionsByReason.max_generations || 0) >= 1,
        'Isolate must proactively recycle after maxContextsPerIsolate'
      );
      assert.ok(res.telemetry.isolates.coldBoots >= 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI, Reporters (Spec, TAP, JSON, HTML), Sharding, and V8 Precise Coverage', () => {
  it('supports TAP, JSON, and self-contained HTML telemetry reporters via CLI', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-test-rep-'));
    try {
      // TAP v13
      const tap = execFileSync(process.execPath, [CLI_BIN, 'test/unit/clock.test.mjs', '--reporter=tap', '--no-disk-cache'], {
        cwd: ROOT_DIR,
        encoding: 'utf8',
      });
      assert.ok(tap.startsWith('TAP version 13\n'));
      assert.ok(tap.includes('ok 1 -'));
      assert.ok(tap.includes('1..2'));

      // JSON
      const jsonRaw = execFileSync(
        process.execPath,
        [CLI_BIN, 'test/unit/bindings.test.mjs', '--reporter=json', '--no-disk-cache'],
        { cwd: ROOT_DIR, encoding: 'utf8' }
      );
      const parsed = JSON.parse(jsonRaw);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.summary.passedTests, 4);
      assert.ok(parsed.telemetry.isolates.coldBoots >= 1);
      assert.ok(parsed.telemetry.contexts.totalCreated >= 1);

      // HTML report written to file
      const htmlPath = path.join(tmpOut, 'report.html');
      execFileSync(
        process.execPath,
        [CLI_BIN, 'test/unit', '--reporter=html', `--report-file=${htmlPath}`, '--no-disk-cache'],
        { cwd: ROOT_DIR, encoding: 'utf8' }
      );
      const html = fs.readFileSync(htmlPath, 'utf8');
      assert.ok(html.includes('<!DOCTYPE html>'));
      assert.ok(html.includes('V8 Isolate Swimlane Timeline'));
      assert.ok(html.includes('ALL TESTS PASSED'));
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('collects V8 Inspector precise line, function, and branch coverage', async () => {
    const res = await runTests([path.join(ROOT_DIR, 'test/compat/typescript-native.test.ts'), path.join(ROOT_DIR, 'test/unit/vfs.test.mjs')], {
      rootDir: ROOT_DIR,
      isolates: 2,
      coverage: true,
      diskCache: false,
    });

    assert.equal(res.ok, true);
    assert.ok(res.coverage, 'Coverage object must be present');
    assert.ok(res.coverage.files.length >= 2, 'Should capture coverage for imported source files');

    const mathCov = res.coverage.files.find((f) => f.file.endsWith('math-helper.ts'));
    assert.ok(mathCov, 'Should capture coverage for TypeScript module math-helper.ts');
    assert.ok(mathCov.lines.pct >= 90, `Expected high line coverage for math-helper.ts, got ${mathCov.lines.pct}%`);

    const vfsCov = res.coverage.files.find((f) => f.file.endsWith('vfs.mjs'));
    assert.ok(vfsCov, 'Should capture coverage for vfs.mjs');
    assert.ok(vfsCov.lines.covered > 0);
  });

  it('splits test files deterministically with --shard 1/2 and --shard 2/2', async () => {
    const s1 = await runTests([path.join(ROOT_DIR, 'test/unit')], {
      rootDir: ROOT_DIR,
      shard: '1/2',
      isolates: 2,
      diskCache: false,
    });
    const s2 = await runTests([path.join(ROOT_DIR, 'test/unit')], {
      rootDir: ROOT_DIR,
      shard: '2/2',
      isolates: 2,
      diskCache: false,
    });

    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    const set1 = new Set(s1.files.map((f) => f.relPath));
    const set2 = new Set(s2.files.map((f) => f.relPath));
    for (const f of set1) assert.equal(set2.has(f), false, 'Shards must be disjoint');
    assert.equal(set1.size + set2.size, 5, 'Shards must partition all 5 unit test files');
  });

  it('supports --grep filtering and --bail early termination', async () => {
    const dir = makeTempSuite({
      '01-fail.test.mjs': `
        import { test, expect } from 'edge:test';
        test('alpha fail', () => { expect(1).toBe(2); });
        test('beta pass', () => { expect(1).toBe(1); });
      `,
      '02-later.test.mjs': `
        import { test, expect } from 'edge:test';
        test('gamma pass', () => { expect(2).toBe(2); });
      `,
      '03-latest.test.mjs': `
        import { test, expect } from 'edge:test';
        test('delta pass', () => { expect(3).toBe(3); });
      `,
    });
    try {
      const grepped = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        grep: 'beta|gamma',
        diskCache: false,
      });
      assert.equal(grepped.ok, true);
      assert.equal(grepped.summary.passedTests, 2);

      const bailed = await runTests([dir], {
        rootDir: dir,
        isolates: 1,
        bail: true,
        diskCache: false,
      });
      assert.equal(bailed.ok, false);
      assert.ok(
        bailed.files.some((f) => f.bailed === true),
        'Remaining queued files must be marked bailed after first failure'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
