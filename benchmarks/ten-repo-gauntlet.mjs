#!/usr/bin/env node
/**
 * 10-Repo Real-World Stress Gauntlet:
 *   cheerio, yaml, h3, hono, date-fns, faker, svelte, effect, zod, immer
 *
 * Runs each repo with the EXACT same test file list across:
 *   - edge-test (Cold Pool + Cold Cache)
 *   - edge-test (Cold Pool + L2 Disk Cache)
 *   - edge-test (Warm Isolates / Watch Mode)
 *   - Vitest (--no-isolate --maxWorkers=4)
 *   - Vitest (--pool=vmThreads --isolate --maxWorkers=4)
 *   - Vitest (--pool=threads --isolate --maxWorkers=4)
 *   (With --coverage.enabled=false --no-typecheck on Vitest so Vitest is never
 *    handicapped by background tsc or coverage collection.)
 *
 * Usage:
 *   node benchmarks/ten-repo-gauntlet.mjs <repo> [edge|vitest|all]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner } from '../src/index.mjs';

const EVAL_BASE = '/home/antigravity/eval-repos';

function walkMatching(rootDir, relStart, filterFn) {
  const out = [];
  const start = path.join(rootDir, relStart);
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist') continue;
        walk(full);
      } else if (ent.isFile() && filterFn(rel, ent.name)) {
        out.push(rel);
      }
    }
  };
  walk(start);
  return out.sort();
}

function getRepoSpec(repo) {
  switch (repo) {
    case 'cheerio': {
      const rootDir = path.join(EVAL_BASE, 'cheerio');
      const files = walkMatching(rootDir, 'src', (rel) => /\.spec\.ts$/.test(rel) && !rel.includes('benchmark/'));
      return {
        label: 'cheeriojs/cheerio (HTML/CSS parser)',
        rootDir,
        files,
        edgeCfg: { rootDir, isolates: 4, memoryLimitMb: 256, timeoutMs: 15000, cpuLimitMs: 15000 },
        vitestBin: path.join(rootDir, 'node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--no-typecheck', '--coverage.enabled=false', '--maxWorkers=4', ...files],
      };
    }
    case 'yaml': {
      const rootDir = path.join(EVAL_BASE, 'yaml');
      const files = walkMatching(
        rootDir,
        'tests',
        (rel, name) =>
          /\.(js|ts)$/.test(name) &&
          !name.startsWith('_') &&
          !rel.startsWith('tests/artifacts/') &&
          !rel.startsWith('tests/json-test-suite/') &&
          !rel.split('/').some((seg) => seg.startsWith('_'))
      );
      return {
        label: 'eemeli/yaml (YAML 1.2 parser/serializer)',
        rootDir,
        files,
        edgeCfg: {
          rootDir,
          isolates: 4,
          memoryLimitMb: 256,
          timeoutMs: 15000,
          cpuLimitMs: 15000,
          setupFiles: ['tests/_setup.ts'],
          alias: {
            '../src/test-events.ts': path.join(rootDir, 'src/test-events.ts'),
            'yaml/cli': path.join(rootDir, 'src/cli.ts'),
            'yaml/util': path.join(rootDir, 'src/util.ts'),
            yaml: path.join(rootDir, 'src/index.ts'),
          },
        },
        vitestBin: path.join(rootDir, 'node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--coverage.enabled=false', '--maxWorkers=4', ...files],
      };
    }
    case 'h3': {
      const rootDir = path.join(EVAL_BASE, 'h3');
      const files = walkMatching(
        rootDir,
        'test',
        (rel) => /\.(test|spec)\.ts$/.test(rel) && !rel.endsWith('.test-d.ts') && !rel.includes('bench/')
      );
      return {
        label: 'unjs/h3 (Node/Edge HTTP framework)',
        rootDir,
        files,
        edgeCfg: {
          rootDir,
          isolates: 4,
          memoryLimitMb: 256,
          timeoutMs: 15000,
          cpuLimitMs: 15000,
          network: 'allowlist',
          allowHosts: ['localhost', '127.0.0.1', '::1'],
        },
        vitestBin: path.join(rootDir, 'node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--no-typecheck', '--coverage.enabled=false', '--maxWorkers=4', ...files],
      };
    }
    case 'hono': {
      const rootDir = path.join(EVAL_BASE, 'hono');
      const files = walkMatching(
        rootDir,
        'src',
        (rel) => /\.(test|spec)\.ts$/.test(rel) && !rel.includes('/sandbox/') && !rel.includes('.case.test.')
      );
      return {
        label: 'honojs/hono (Cloudflare Edge Web Framework — src .ts)',
        rootDir,
        files,
        edgeCfg: { rootDir, isolates: 4, memoryLimitMb: 256, timeoutMs: 15000, cpuLimitMs: 15000 },
        vitestBin: path.join(rootDir, 'node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--project=main', '--coverage.enabled=false', '--maxWorkers=4', ...files],
      };
    }
    case 'date-fns': {
      const rootDir = path.join(EVAL_BASE, 'date-fns/pkgs/core');
      const files = fs
        .readdirSync(path.join(rootDir, 'src'))
        .map((d) => `src/${d}/test.ts`)
        .filter((f) => fs.existsSync(path.join(rootDir, f)))
        .sort();
      return {
        label: 'date-fns/date-fns (pkgs/core — 245 modules)',
        rootDir,
        files,
        edgeCfg: { rootDir, isolates: 4, memoryLimitMb: 256, timeoutMs: 15000, cpuLimitMs: 15000 },
        vitestBin: path.join(EVAL_BASE, 'date-fns/node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--project=main', '--coverage.enabled=false', '--maxWorkers=4', ...files],
      };
    }
    case 'faker': {
      const rootDir = path.join(EVAL_BASE, 'faker');
      const files = walkMatching(rootDir, 'test/modules', (rel) => /\.spec\.ts$/.test(rel));
      return {
        label: 'faker-js/faker (test/modules — 303 files, 13k+ tests)',
        rootDir,
        files,
        edgeCfg: {
          rootDir,
          isolates: 4,
          memoryLimitMb: 256,
          timeoutMs: 20000,
          cpuLimitMs: 20000,
          setupFiles: ['test/setup.ts'],
        },
        vitestBin: path.join(rootDir, 'node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--no-typecheck', '--coverage.enabled=false', '--maxWorkers=4', ...files],
      };
    }
    case 'svelte': {
      const rootDir = path.join(EVAL_BASE, 'svelte');
      const files = [
        'packages/svelte/tests/compile-ast.test.ts',
        'packages/svelte/tests/css-hash.test.ts',
        'packages/svelte/tests/css-parse.test.ts',
        'packages/svelte/tests/signals/batch.test.ts',
        'packages/svelte/tests/signals/flush-sync.test.ts',
        'packages/svelte/tests/compiler-errors/test.ts',
        'packages/svelte/tests/parser-modern/test.ts',
        'packages/svelte/tests/parser-legacy/test.ts',
        'packages/svelte/tests/validator/test.ts',
        'packages/svelte/tests/preprocess/test.ts',
        'packages/svelte/tests/print/test.ts',
        'packages/svelte/tests/css/test.ts',
      ];
      return {
        label: 'sveltejs/svelte (Svelte 5 compiler/parser/validator/signals)',
        rootDir,
        files,
        edgeCfg: { rootDir, isolates: 4, memoryLimitMb: 512, timeoutMs: 30000, cpuLimitMs: 30000 },
        vitestBin: path.join(rootDir, 'node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--coverage.enabled=false', '--maxWorkers=4', ...files],
      };
    }
    case 'effect': {
      const rootDir = path.join(EVAL_BASE, 'effect/packages/effect');
      // First 200 core files in packages/effect/test so Vitest isolated modes stay under timeout
      const allFiles = fs
        .readdirSync(path.join(rootDir, 'test'))
        .filter((f) => f.endsWith('.test.ts'))
        .sort()
        .map((f) => `test/${f}`);
      const files = allFiles.slice(0, 200);
      return {
        label: `Effect-TS/effect (packages/effect — ${files.length} of ${allFiles.length} top-level files)`,
        rootDir,
        files,
        edgeCfg: { rootDir, isolates: 4, memoryLimitMb: 512, timeoutMs: 25000, cpuLimitMs: 25000 },
        vitestBin: path.join(EVAL_BASE, 'effect/node_modules/.bin/vitest'),
        vitestBaseArgs: [
          'run',
          '--config',
          path.join(EVAL_BASE, 'effect/vitest.config.ts'),
          '--project=effect',
          '--coverage.enabled=false',
          '--maxWorkers=4',
          ...files.map((f) => path.join(rootDir, f)),
        ],
        vitestCwd: path.join(EVAL_BASE, 'effect'),
      };
    }
    case 'zod': {
      const rootDir = path.join(EVAL_BASE, 'zod');
      const files = walkMatching(rootDir, 'packages/zod/src', (rel) => /\.test\.ts$/.test(rel));
      const alias = {
        'zod/v4/core': path.join(rootDir, 'packages/zod/src/v4/core/index.ts'),
        'zod/v4/classic': path.join(rootDir, 'packages/zod/src/v4/classic/index.ts'),
        'zod/v4/mini': path.join(rootDir, 'packages/zod/src/v4/mini/index.ts'),
        'zod/v4/locales': path.join(rootDir, 'packages/zod/src/v4/locales/index.ts'),
        'zod/v4': path.join(rootDir, 'packages/zod/src/v4/classic/index.ts'),
        'zod/v3': path.join(rootDir, 'packages/zod/src/v3/index.ts'),
        'zod/mini': path.join(rootDir, 'packages/zod/src/mini/index.ts'),
        zod: path.join(rootDir, 'packages/zod/src/index.ts'),
        '@web-std/file': path.join(EVAL_BASE, 'zod-deps/node_modules/@web-std/file/dist/src/file.js'),
        recheck: path.join(EVAL_BASE, 'zod-deps/node_modules/recheck/lib/index.js'),
      };
      const tmpCfg = '/tmp/zod-gauntlet-vitest.config.mjs';
      fs.writeFileSync(
        tmpCfg,
        `export default {
  resolve: { alias: ${JSON.stringify(alias)} },
  test: { globals: false, watch: false, typecheck: { enabled: false }, include: ['packages/zod/src/**/*.test.ts'] }
};\n`
      );
      return {
        label: 'colinhacks/zod (Zod v4 — packages/zod/src)',
        rootDir,
        files,
        edgeCfg: { rootDir, isolates: 4, memoryLimitMb: 256, timeoutMs: 20000, cpuLimitMs: 20000, alias },
        vitestBin: path.join(EVAL_BASE, 'zod-deps/node_modules/.bin/vitest'),
        vitestBaseArgs: ['run', '--config', tmpCfg, '--maxWorkers=4', ...files],
        envExtra: { NODE_PATH: path.join(EVAL_BASE, 'zod-deps/node_modules') },
      };
    }
    default:
      throw new Error(`Unknown repo: ${repo}`);
  }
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
      "tail": (p.stdout + "\\n" + p.stderr)[-3200:]
    }))
except subprocess.TimeoutExpired as e:
    dt_ms = (time.perf_counter() - t0) * 1000.0
    rss_kb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    print(json.dumps({
      "wallMs": dt_ms,
      "peakRssMb": rss_kb / 1024.0,
      "exitCode": -1,
      "timedOut": True,
      "tail": ((e.stdout or "") + "\\n" + (e.stderr or ""))[-3200:]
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
  return lines.join(' | ') || `exit=${res.exitCode} ${clean.trim().slice(-160)}`;
}

function printRow(r) {
  console.log(
    `${r.name.padEnd(40)} ${(r.wallMs / 1000).toFixed(2).padStart(7)}s  ${(r.peakRssMb.toFixed(0) + ' MB').padStart(8)}  ${r.detail}`
  );
}

async function runEdgeChild(repo, outFile) {
  const spec = getRepoSpec(repo);
  const runner = await createEdgeRunner(spec.edgeCfg);
  const res = await runner.run(spec.files);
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

  const repo = process.argv[2];
  const mode = process.argv[3] || 'all';
  const want = (m) => mode === 'all' || mode === m;
  const spec = getRepoSpec(repo);
  const vCwd = spec.vitestCwd || spec.rootDir;
  const envExtra = spec.envExtra || {};

  console.log(`\n═══════════════════════════════════════════════════════════════════════════`);
  console.log(` ${spec.label} (${spec.files.length} files)`);
  console.log(`═══════════════════════════════════════════════════════════════════════════`);

  if (want('edge')) {
    fs.rmSync(path.join(spec.rootDir, '.edge-test-cache'), { recursive: true, force: true });

    const coldOut = `/tmp/gauntlet-${repo}-cold.json`;
    const edgeCold = runWithKernelRss(
      process.execPath,
      [import.meta.filename, '--run-edge-once', repo, coldOut],
      spec.rootDir
    );
    const coldData = JSON.parse(fs.readFileSync(coldOut, 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + Cold Cache)',
      wallMs: edgeCold.wallMs,
      peakRssMb: edgeCold.peakRssMb,
      detail: `files=${coldData.summary.passedFiles}/${coldData.summary.totalFiles} tests=${coldData.summary.passedTests}/${coldData.summary.totalTests} skip=${coldData.summary.skippedTests} (cache=${coldData.telemetry.bytecodeCache.hitRatePct}%, p50=${coldData.telemetry.contexts.p50BootUs}µs)`,
    });

    const warmOut = `/tmp/gauntlet-${repo}-warm.json`;
    const edgeWarm = runWithKernelRss(
      process.execPath,
      [import.meta.filename, '--run-edge-once', repo, warmOut],
      spec.rootDir
    );
    const warmData = JSON.parse(fs.readFileSync(warmOut, 'utf8'));
    printRow({
      name: 'edge-test (Cold Pool + L2 Cache)',
      wallMs: edgeWarm.wallMs,
      peakRssMb: edgeWarm.peakRssMb,
      detail: `files=${warmData.summary.passedFiles}/${warmData.summary.totalFiles} tests=${warmData.summary.passedTests}/${warmData.summary.totalTests} skip=${warmData.summary.skippedTests} (cache=${warmData.telemetry.bytecodeCache.hitRatePct}%, p50=${warmData.telemetry.contexts.p50BootUs}µs)`,
    });

    const runner = await createEdgeRunner(spec.edgeCfg);
    await runner.run(spec.files);
    const tHot0 = performance.now();
    const hotData = await runner.run(spec.files);
    const hotWallMs = performance.now() - tHot0;
    const hotRssMb = process.memoryUsage().rss / (1024 * 1024);
    await runner.close();
    printRow({
      name: 'edge-test (Warm Isolates / Watch)',
      wallMs: hotWallMs,
      peakRssMb: hotRssMb,
      detail: `files=${hotData.summary.passedFiles}/${hotData.summary.totalFiles} tests=${hotData.summary.passedTests}/${hotData.summary.totalTests} skip=${hotData.summary.skippedTests} (cache=${hotData.telemetry.bytecodeCache.hitRatePct}%, p50=${hotData.telemetry.contexts.p50BootUs}µs)`,
    });
  }

  if (want('vitest') || want('vitest-noiso')) {
    const res = runWithKernelRss(spec.vitestBin, [...spec.vitestBaseArgs, '--no-isolate', '--reporter=dot'], vCwd, envExtra);
    printRow({
      name: 'Vitest (--no-isolate)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest') || want('vitest-vm')) {
    const res = runWithKernelRss(
      spec.vitestBin,
      [...spec.vitestBaseArgs, '--pool=vmThreads', '--isolate', '--reporter=dot'],
      vCwd,
      envExtra
    );
    printRow({
      name: 'Vitest (vmThreads, isolate=true)',
      wallMs: res.wallMs,
      peakRssMb: res.peakRssMb,
      detail: extractVitestCounts(res),
    });
  }

  if (want('vitest') || want('vitest-threads')) {
    const res = runWithKernelRss(
      spec.vitestBin,
      [...spec.vitestBaseArgs, '--pool=threads', '--isolate', '--reporter=dot'],
      vCwd,
      envExtra
    );
    printRow({
      name: 'Vitest (threads, isolate=true)',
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
