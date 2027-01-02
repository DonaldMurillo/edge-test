import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { discoverTestFiles } from '../discovery.mjs';
import { IsolatePool } from './isolate-pool.mjs';
import { EdgeTelemetry } from './telemetry.mjs';
import { aggregateCoverage, checkCoverageThresholds } from './coverage.mjs';
import { collectGitChangedLines, computeDiffCoverage } from './diff-coverage.mjs';

/**
 * Persistent EdgeRunner controller:
 *   - Keeps a warm V8 Isolate Pool alive across repeated runs / watch mode.
 *   - Maintains a reverse dependency graph (`depFile -> Set<testFile>`) so
 *     modifying a source file in watch mode re-runs ONLY impacted test files
 *     inside warm isolates in milliseconds.
 */
export class EdgeRunner {
  constructor(config) {
    this.config = config;
    this.pool = null;
    this.telemetry = null;
    /** @type {Map<string, Set<string>>} */
    this.reverseDeps = new Map();
    /** @type {Map<string, object>} */
    this.fileCatalog = new Map();
  }

  async start({ onTestEvent = null, onFileResult = null } = {}) {
    this.telemetry = new EdgeTelemetry();
    this.pool = new IsolatePool(this.config, {
      telemetry: this.telemetry,
      onTestEvent,
      onFileResult,
    });
    await this.pool.start();
  }

  async run(targets = [], options = {}) {
    if (this.config.flakeHunt && Number(this.config.flakeHunt) >= 2 && !options._skipFlakeHunt) {
      const { runFlakeHunt } = await import('./flake-hunter.mjs');
      return runFlakeHunt(this, targets, {
        iterations: Number(this.config.flakeHunt),
        jitterMs: Number(this.config.flakeJitterMs) || 0,
        overlay: options.overlay || null,
      });
    }
    if (this.config.hybrid && !options._skipHybrid) {
      const { runHybridSuite } = await import('./hybrid-router.mjs');
      return runHybridSuite(this, targets, options);
    }
    const discovered = discoverTestFiles(targets, this.config, { overlay: options.overlay || null });
    return this.runDiscovered(discovered, options);
  }

  async runDiscovered(
    discovered = [],
    { onTestEvent = null, onFileResult = null, runOverrides = null, overlay = null } = {}
  ) {
    const freshPool = !this.pool;
    if (freshPool) {
      await this.start({ onTestEvent, onFileResult });
    } else {
      this.telemetry = new EdgeTelemetry();
      this.pool.telemetry = this.telemetry;
      this.pool.onTestEvent = onTestEvent;
      this.pool.onFileResult = onFileResult;
    }

    if (!overlay) {
      for (const entry of discovered) {
        this.fileCatalog.set(entry.filePath, entry);
      }
    }

    // Apply per-run overrides (used by persistent daemon client requests & flake hunter)
    const prevGrep = this.config.grep;
    const prevBail = this.config.bail;
    const prevJitter = this.config.flakeJitterMs;
    const prevSeed = this.config.flakeSeed;
    if (runOverrides) {
      if (runOverrides.grep !== undefined) this.config.grep = runOverrides.grep;
      if (runOverrides.bail !== undefined) this.config.bail = runOverrides.bail;
      if (runOverrides.flakeJitterMs !== undefined) this.config.flakeJitterMs = runOverrides.flakeJitterMs;
      if (runOverrides.flakeSeed !== undefined) this.config.flakeSeed = runOverrides.flakeSeed;
    }

    try {
      // Apply --repeat N
      const repeatCount = Math.max(1, Number(runOverrides?.repeat ?? this.config.repeat) || 1);
      const runBatch = [];
      for (let r = 0; r < repeatCount; r += 1) {
        for (const entry of discovered) {
          runBatch.push(entry);
        }
      }

      const fileResults = await this.pool.runFiles(runBatch, { overlay });

      // Update reverse dependency graph for smart watch-mode & daemon incremental invalidation
      // (skip mutating shared reverseDeps for ephemeral remote overlays so tenants don't pollute base graph)
      if (!overlay) {
        for (const res of fileResults) {
          for (const dep of res.dependencies || []) {
            const absDep = path.resolve(dep);
            if (!this.reverseDeps.has(absDep)) {
              this.reverseDeps.set(absDep, new Set());
            }
            this.reverseDeps.get(absDep).add(res.filePath);
          }
        }
      }

      let coverage = null;
      if (this.config.coverage) {
        const rawCov = await this.pool.collectAllCoverage();
        coverage = aggregateCoverage(rawCov, {
          rootDir: this.config.rootDir,
          transformOptions: {
            transpiler: this.config.transpiler,
            jsx: this.config.jsx,
            jsxImportSource: this.config.jsxImportSource,
            rootDir: this.config.rootDir,
          },
        });
      }

      const thresholdResult =
        this.config.coverage && !runOverrides?._skipThresholds
          ? checkCoverageThresholds(coverage, this.config.coverageThresholds)
          : null;

      let diffCoverage = null;
      if (this.config.coverage && this.config.coverageDiff && !runOverrides?._skipThresholds) {
        const changedLines = collectGitChangedLines(this.config.rootDir, { since: this.config.since || null });
        const diffThreshold = typeof this.config.coverageDiff === 'number' ? this.config.coverageDiff : null;
        diffCoverage = computeDiffCoverage(coverage, changedLines, {
          threshold: diffThreshold,
          since: this.config.since || null,
        });
      }

      const telemetry = this.telemetry.finish();
      const summary = summarizeResults(fileResults);

      return {
        ok:
          summary.failedTests === 0 &&
          summary.failedFiles === 0 &&
          (!thresholdResult || thresholdResult.ok) &&
          (!diffCoverage || diffCoverage.ok),
        summary,
        files: fileResults,
        telemetry,
        coverage,
        ...(thresholdResult && thresholdResult.thresholds ? { coverageThresholds: thresholdResult } : {}),
        ...(diffCoverage ? { diffCoverage } : {}),
        config: this.config,
      };
    } finally {
      if (runOverrides) {
        this.config.grep = prevGrep;
        this.config.bail = prevBail;
        this.config.flakeJitterMs = prevJitter;
        this.config.flakeSeed = prevSeed;
      }
    }
  }

  /**
   * Resolve which test files are impacted by a changed file in watch mode / daemon mode.
   */
  getImpactedTestFiles(changedPath) {
    const abs = path.resolve(this.config.rootDir, changedPath);
    const out = new Set();
    if (this.fileCatalog.has(abs)) out.add(abs);
    const impacted = this.reverseDeps.get(abs);
    if (impacted) {
      for (const tf of impacted) out.add(tf);
    }
    return Array.from(out);
  }

  /**
   * Invalidate compiled source caches across warm isolates for changed files.
   */
  invalidateFiles(filePaths = []) {
    if (this.pool) {
      this.pool.invalidateFiles(filePaths);
    }
  }

  /**
   * Trigger Cloudflare-style rolling isolate recycling for aged/high-heap idle isolates.
   */
  async rollingRecycle(opts = {}) {
    if (!this.pool) return [];
    return this.pool.rollingRecycle(opts);
  }

  /**
   * Live snapshot of pool & dependency graph status for the daemon.
   */
  getPoolStatus() {
    return {
      running: Boolean(this.pool),
      catalogFiles: this.fileCatalog.size,
      trackedDependencies: this.reverseDeps.size,
      pool: this.pool ? this.pool.getStatus() : null,
    };
  }

  async close() {
    if (this.pool) {
      await this.pool.close();
      this.pool = null;
    }
  }
}

export async function createEdgeRunner(overrides = {}) {
  const config = await loadConfig(overrides);
  return new EdgeRunner(config);
}

/**
 * Convenience single-run entrypoint: boots warm V8 Isolate Pool, runs discovered
 * tests, collects telemetry & optional coverage, shuts down pool cleanly.
 */
export async function runTests(targets = [], overrides = {}, callbacks = {}) {
  const runner = await createEdgeRunner(overrides);
  try {
    return await runner.run(targets, callbacks);
  } finally {
    await runner.close();
  }
}

export function summarizeResults(fileResults) {
  let totalFiles = fileResults.length;
  let passedFiles = 0;
  let failedFiles = 0;
  let totalTests = 0;
  let passedTests = 0;
  let failedTests = 0;
  let skippedTests = 0;
  let todoTests = 0;
  let leakedHandleTests = 0;
  let evictedFiles = 0;

  for (const f of fileResults) {
    if (f.evicted) evictedFiles += 1;
    let fileHasFailure = Boolean(f.fileError);
    for (const t of f.tests || []) {
      totalTests += 1;
      if (t.status === 'passed') passedTests += 1;
      else if (t.status === 'failed') {
        failedTests += 1;
        fileHasFailure = true;
      } else if (t.status === 'skipped') skippedTests += 1;
      else if (t.status === 'todo') todoTests += 1;

      if (t.leakedHandles) leakedHandleTests += 1;
    }
    if (fileHasFailure) failedFiles += 1;
    else passedFiles += 1;
  }

  return {
    totalFiles,
    passedFiles,
    failedFiles,
    totalTests,
    passedTests,
    failedTests,
    skippedTests,
    todoTests,
    leakedHandleTests,
    evictedFiles,
  };
}
