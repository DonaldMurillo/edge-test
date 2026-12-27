import { discoverTestFiles } from '../discovery.mjs';
import { summarizeResults } from './runner.mjs';

/**
 * Deterministic Sub-Second Flake Hunter.
 *
 * Leverages `edge-test`'s ~1 ms fresh `v8::Context` realm multiplexing inside warm
 * V8 Isolates to execute discovered test files `N` times with shuffled file ordering
 * (and optional randomized timer jitter), surfacing intermittent race conditions
 * and flaky tests before merge.
 */
export async function runFlakeHunt(
  runner,
  targets = [],
  { iterations = 10, shuffle = true, jitterMs = 0, overlay = null, onIteration = null } = {}
) {
  const totalStart = performance.now();
  const count = Math.max(2, Math.min(200, Number.parseInt(iterations, 10) || 10));
  const discovered = discoverTestFiles(targets, runner.config, { overlay });

  /** @type {Map<string, object>} */
  const testStats = new Map();
  let lastResult = null;
  const iterationTimingsMs = [];

  for (let iter = 1; iter <= count; iter += 1) {
    const iterStart = performance.now();
    const batch = iter === 1 || !shuffle ? [...discovered] : fisherYatesShuffle([...discovered], iter);
    const res = await runner.runDiscovered(batch, {
      overlay,
      runOverrides: {
        bail: false,
        repeat: 1,
        _skipThresholds: true,
        ...(jitterMs > 0 ? { flakeJitterMs: jitterMs, flakeSeed: iter } : {}),
      },
    });
    lastResult = res;
    const iterWallMs = Number((performance.now() - iterStart).toFixed(1));
    iterationTimingsMs.push(iterWallMs);

    for (const file of res.files || []) {
      if (file.fileError) {
        const key = `${file.relPath}::__file_error__`;
        let stat = testStats.get(key);
        if (!stat) {
          stat = {
            relPath: file.relPath,
            filePath: file.filePath,
            fullName: `[File Error] ${file.relPath}`,
            passed: 0,
            failed: 0,
            skipped: 0,
            failedIterations: [],
            sampleError: null,
          };
          testStats.set(key, stat);
        }
        stat.failed += 1;
        stat.failedIterations.push(iter);
        if (!stat.sampleError) stat.sampleError = file.fileError.message || 'File error';
      }

      for (const t of file.tests || []) {
        const key = `${file.relPath}::${t.fullName || t.name}`;
        let stat = testStats.get(key);
        if (!stat) {
          stat = {
            relPath: file.relPath,
            filePath: file.filePath,
            fullName: t.fullName || t.name,
            passed: 0,
            failed: 0,
            skipped: 0,
            failedIterations: [],
            sampleError: null,
          };
          testStats.set(key, stat);
        }
        if (t.status === 'passed') {
          stat.passed += 1;
        } else if (t.status === 'failed') {
          stat.failed += 1;
          stat.failedIterations.push(iter);
          if (!stat.sampleError) stat.sampleError = t.error?.message || 'Test failed';
        } else {
          stat.skipped += 1;
        }
      }
    }

    if (onIteration) {
      onIteration({ iteration: iter, total: count, wallMs: iterWallMs, ok: res.ok });
    }
  }

  const flakyTests = [];
  const consistentFailures = [];
  let stablePasses = 0;

  for (const stat of testStats.values()) {
    if (stat.passed > 0 && stat.failed > 0) {
      flakyTests.push({
        ...stat,
        flakeRatePct: Number(((stat.failed / (stat.passed + stat.failed)) * 100).toFixed(1)),
      });
    } else if (stat.failed > 0 && stat.passed === 0) {
      consistentFailures.push(stat);
    } else if (stat.passed > 0) {
      stablePasses += 1;
    }
  }

  flakyTests.sort((a, b) => b.failed - a.failed || a.relPath.localeCompare(b.relPath));
  consistentFailures.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const totalWallMs = Number((performance.now() - totalStart).toFixed(1));
  const avgIterMs = Number((totalWallMs / count).toFixed(1));
  const files = lastResult?.files || [];
  const summary = summarizeResults(files);

  return {
    ok: flakyTests.length === 0 && consistentFailures.length === 0,
    summary,
    files,
    telemetry: lastResult?.telemetry || null,
    coverage: lastResult?.coverage || null,
    config: runner.config,
    flakeHunt: {
      iterations: count,
      shuffle: Boolean(shuffle),
      jitterMs,
      totalWallMs,
      avgIterationMs: avgIterMs,
      iterationTimingsMs,
      uniqueTestsTracked: testStats.size,
      stablePasses,
      flakyCount: flakyTests.length,
      consistentFailCount: consistentFailures.length,
      flakyTests,
      consistentFailures,
    },
  };
}

function fisherYatesShuffle(arr, seed) {
  let s = (seed * 2654435761) >>> 0;
  const nextRand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
