import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createEdgeRunner } from '../coordinator/runner.mjs';
import { formatLcovReport } from '../coordinator/coverage.mjs';
import { discoverTestFiles } from '../discovery.mjs';

const FULL_INVALIDATION_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'jsconfig.json',
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
  'vite.config.mjs',
  'jest.config.js',
  'jest.config.cjs',
  'jest.config.mjs',
  'jest.config.ts',
  'jest.config.json',
  'edge-test.config.mjs',
  'edge-test.config.js',
  'edge-test.config.json',
]);

const TEST_FILE_PATTERN = /\.(test|spec)\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/;

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function isLoopbackHost(host) {
  const h = String(host || '127.0.0.1').trim().toLowerCase();
  return h === '127.0.0.1' || h === '::1' || h === 'localhost' || h === '[::1]';
}

function timingSafeBearerEqual(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string' || !expectedToken) {
    return false;
  }
  const expectedHeader = `Bearer ${expectedToken}`;
  const a = crypto.createHash('sha256').update(authHeader, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expectedHeader, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Strictly verify that an incoming client path stays within `rootDir` (blocks path traversal).
 */
export function assertPathInsideRoot(rootDir, rawPath, fieldName = 'path') {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    throw new HttpError(400, `Invalid ${fieldName}: expected non-empty path string`);
  }
  const root = path.resolve(rootDir);
  const abs = path.resolve(root, rawPath);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (abs !== root && !abs.startsWith(rootPrefix)) {
    throw new HttpError(400, `Path traversal rejected in ${fieldName}: "${rawPath}" escapes project root`);
  }
  return abs;
}

/**
 * Validate a git ref passed to `git diff --name-only <ref> --` to prevent flag injection.
 */
export function assertSafeGitRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 256) {
    throw new HttpError(400, 'Invalid git ref in "since"');
  }
  if (ref.startsWith('-') || /[\s\0\r\n]/.test(ref)) {
    throw new HttpError(400, `Unsafe git ref rejected in "since": "${ref}"`);
  }
  return ref;
}

function sanitizePublicConfig(config) {
  if (!config || typeof config !== 'object') return null;
  const copy = { ...config };
  delete copy.daemonToken;
  delete copy.env;
  return copy;
}

function parseOverlayPayload(rootDir, payload, { maxBytes, maxFiles }) {
  const rawFiles = payload?.overlayFiles;
  const rawDeleted = payload?.deletedFiles;
  const hasFiles = rawFiles && typeof rawFiles === 'object' && !Array.isArray(rawFiles) && Object.keys(rawFiles).length > 0;
  const hasDeleted = Array.isArray(rawDeleted) && rawDeleted.length > 0;
  if (!hasFiles && !hasDeleted) return null;

  const files = {};
  const deleted = [];
  let totalBytes = 0;
  let fileCount = 0;

  if (hasFiles) {
    const entries = Object.entries(rawFiles);
    if (entries.length > maxFiles) {
      throw new HttpError(413, `Remote overlay exceeds max file limit (${entries.length} > ${maxFiles})`);
    }
    for (const [relOrPath, val] of entries) {
      const abs = assertPathInsideRoot(rootDir, relOrPath, 'overlayFiles');
      let content;
      if (typeof val === 'string') {
        content = val;
      } else if (val && typeof val === 'object' && val.encoding === 'base64' && typeof val.content === 'string') {
        content = Buffer.from(val.content, 'base64').toString('utf8');
      } else {
        throw new HttpError(400, `Invalid overlay content for "${relOrPath}"`);
      }
      const byteLen = Buffer.byteLength(content, 'utf8');
      totalBytes += byteLen;
      if (totalBytes > maxBytes) {
        throw new HttpError(413, `Remote overlay exceeds max payload size (${maxBytes} bytes)`);
      }
      files[abs] = content;
      fileCount += 1;
    }
  }

  if (hasDeleted) {
    if (rawDeleted.length > maxFiles) {
      throw new HttpError(413, `Remote overlay deletedFiles exceeds max limit (${rawDeleted.length} > ${maxFiles})`);
    }
    for (const delPath of rawDeleted) {
      const abs = assertPathInsideRoot(rootDir, delPath, 'deletedFiles');
      deleted.push(abs);
    }
  }

  return {
    files,
    deleted,
    stats: {
      files: fileCount,
      deleted: deleted.length,
      bytes: totalBytes,
      baseCommit: typeof payload?.baseCommit === 'string' ? payload.baseCommit.slice(0, 64) : null,
    },
  };
}

/**
 * Production-Hardened Cloudflare-style Always-On Dedicated Warm V8 Isolate Daemon:
 *   - Keeps a warm `EdgeRunner` V8 Isolate Pool + L1/L2 bytecode cache + live reverse
 *     dependency graph alive across runs over a `0600` Unix domain socket or HTTP.
 *   - Enforces constant-time Bearer token auth (`crypto.timingSafeEqual`), non-loopback bind
 *     protection, strict path-traversal validation, git-ref injection guards, queue backpressure,
 *     graceful draining, and config secret redaction.
 *   - Supports ephemeral per-request **Remote CoW Overlay Offloading** (`overlayFiles` / `deletedFiles`),
 *     allowing remote laptops & CI pipelines to run uncommitted edits purely in memory without ever
 *     mutating the server's disk checkout.
 *   - Exposes production ops endpoints: `GET /health`, `GET /ready`, `GET /status`, `GET /metrics` (Prometheus).
 */
export class EdgeDaemonServer {
  constructor(config) {
    this.config = config;
    this.runner = null;
    this.server = null;
    this.startedAt = Date.now();
    this.listeningAddress = null;

    this.maxQueue = Math.max(1, Number(config.daemonMaxQueue) || 32);
    this.maxBodyBytes = Math.max(64 * 1024, Number(config.daemonMaxBodyBytes) || 16 * 1024 * 1024);
    this.maxOverlayBytes = Math.max(64 * 1024, Number(config.daemonMaxOverlayBytes) || 8 * 1024 * 1024);
    this.maxOverlayFiles = Math.max(1, Number(config.daemonMaxOverlayFiles) || 200);

    this.stats = {
      totalRuns: 0,
      totalIncrementalRuns: 0,
      totalRemoteOverlayRuns: 0,
      totalFilesExecuted: 0,
      totalFastFilesExecuted: 0,
      totalHeavyFilesExecuted: 0,
      totalErrors: 0,
      recycledIsolatesTotal: 0,
      lastRunAt: null,
      queuedRequests: 0,
    };

    this._runChain = Promise.resolve();
    this._activeRuns = 0;
    this._recycleTimer = null;
    this._draining = false;
    this._closed = false;
  }

  async start({ warmupTargets = null } = {}) {
    if (this.config.daemonPort !== null && this.config.daemonPort !== undefined && this.config.daemonPort !== '') {
      const host = this.config.daemonHost || '127.0.0.1';
      if (!isLoopbackHost(host) && !this.config.daemonToken && !this.config.daemonAllowUnauthenticated) {
        throw new Error(
          `Refusing to bind edge-test daemon to non-loopback host "${host}" without --daemon-token / EDGE_TEST_TOKEN. ` +
            `Set EDGE_TEST_TOKEN or pass --allow-unauthenticated to explicitly override.`
        );
      }
    }

    this.runner = await createEdgeRunner(this.config);
    await this.runner.start();

    // Optional initial warmup to populate L1 bytecode cache & reverse dependency graph
    if (Array.isArray(warmupTargets)) {
      await this.executeRun({ targets: warmupTargets, full: true });
    }

    this.server = http.createServer((req, res) => {
      this.#handleHttp(req, res).catch((err) => {
        const status = err instanceof HttpError ? err.statusCode : 500;
        if (status >= 500) this.stats.totalErrors += 1;
        this.#sendJson(res, status, { ok: false, error: err?.message || String(err) });
      });
    });

    // Production socket timeouts to defend against slowloris / half-open clients
    this.server.headersTimeout = 15000;
    this.server.keepAliveTimeout = 65000;
    this.server.requestTimeout = Math.max(60000, Number(this.config.daemonRequestTimeoutMs) || 300000);

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      if (this.config.daemonPort !== null && this.config.daemonPort !== undefined && this.config.daemonPort !== '') {
        const host = this.config.daemonHost || '127.0.0.1';
        this.server.listen(Number(this.config.daemonPort), host, () => {
          const addr = this.server.address();
          this.listeningAddress = {
            kind: 'tcp',
            host: addr.address,
            port: addr.port,
          };
          resolve();
        });
      } else {
        const sockPath = this.config.daemonSocket;
        fs.mkdirSync(path.dirname(sockPath), { recursive: true });
        try {
          if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
        } catch {
          // ignore stale socket cleanup error
        }
        this.server.listen(sockPath, () => {
          try {
            fs.chmodSync(sockPath, 0o600);
          } catch {
            // ignore chmod issues on non-POSIX filesystems
          }
          this.listeningAddress = { kind: 'unix', socketPath: sockPath };
          resolve();
        });
      }
    });

    this.#writeMetaFile();
    this.#startRollingRecycler();
    return this.listeningAddress;
  }

  #metaFilePath() {
    return path.join(this.config.cacheDir, 'daemon.meta.json');
  }

  #writeMetaFile() {
    try {
      fs.mkdirSync(this.config.cacheDir, { recursive: true });
      fs.writeFileSync(
        this.#metaFilePath(),
        JSON.stringify(
          {
            pid: process.pid,
            rootDir: this.config.rootDir,
            startedAt: this.startedAt,
            address: this.listeningAddress,
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
    } catch {
      // ignore metadata write errors
    }
  }

  #removeMetaFile() {
    try {
      if (fs.existsSync(this.#metaFilePath())) fs.unlinkSync(this.#metaFilePath());
    } catch {
      // ignore
    }
    if (this.listeningAddress?.kind === 'unix') {
      try {
        if (fs.existsSync(this.listeningAddress.socketPath)) {
          fs.unlinkSync(this.listeningAddress.socketPath);
        }
      } catch {
        // ignore
      }
    }
  }

  #startRollingRecycler() {
    const intervalMs = Math.max(2000, Number(this.config.daemonIdleRecycleMs) || 30000);
    this._recycleTimer = setInterval(async () => {
      if (this._closed || this._draining || this._activeRuns > 0 || !this.runner) return;
      try {
        const recycled = await this.runner.rollingRecycle({
          minContexts: this.config.daemonRecycleAfterContexts || 120,
          heapThresholdRatio: 0.65,
          force: false,
        });
        this.stats.recycledIsolatesTotal += recycled.length;
      } catch {
        // ignore background recycle error
      }
    }, intervalMs);
    this._recycleTimer.unref();
  }

  /**
   * Queue & execute a test run inside the warm isolate pool (supports full, hybrid, incremental, and remote CoW overlay modes).
   */
  executeRun(payload = {}) {
    if (this._draining || this._closed) {
      return Promise.reject(new HttpError(503, 'Daemon is draining and not accepting new runs'));
    }
    if (this.stats.queuedRequests >= this.maxQueue) {
      return Promise.reject(
        new HttpError(429, `Daemon queue limit reached (${this.maxQueue} pending requests). Retry shortly.`)
      );
    }

    // Validate paths & overlay eagerly before queuing so invalid requests fail fast with 400/413
    const validated = this.#validateRunPayload(payload);

    this.stats.queuedRequests += 1;
    const next = this._runChain.then(async () => {
      this.stats.queuedRequests = Math.max(0, this.stats.queuedRequests - 1);
      if (this._closed) {
        throw new HttpError(503, 'Daemon shut down before queued run started');
      }
      this._activeRuns += 1;
      try {
        return await this.#performRun(validated);
      } finally {
        this._activeRuns -= 1;
      }
    });
    // Keep chain alive even if one request rejects
    this._runChain = next.catch(() => {});
    return next;
  }

  #validateRunPayload(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HttpError(400, 'Run payload must be a JSON object');
    }
    const rootDir = this.config.rootDir;

    const rawTargets = Array.isArray(payload.targets) ? payload.targets : [];
    const targets = rawTargets.map((t) => assertPathInsideRoot(rootDir, t, 'targets'));

    const rawChanged = Array.isArray(payload.changedFiles) ? payload.changedFiles : [];
    const changedFiles = rawChanged.map((f) => assertPathInsideRoot(rootDir, f, 'changedFiles'));

    const since = payload.since ? assertSafeGitRef(payload.since) : null;

    const overlay = parseOverlayPayload(rootDir, payload, {
      maxBytes: this.maxOverlayBytes,
      maxFiles: this.maxOverlayFiles,
    });

    if (payload.repeat !== undefined) {
      const r = Number(payload.repeat);
      if (!Number.isInteger(r) || r < 1 || r > 50) {
        throw new HttpError(400, 'Invalid "repeat": expected integer between 1 and 50');
      }
    }

    let coverageThresholds;
    if (payload.coverageThresholds && typeof payload.coverageThresholds === 'object' && !Array.isArray(payload.coverageThresholds)) {
      coverageThresholds = {};
      for (const k of ['lines', 'functions', 'branches']) {
        const v = payload.coverageThresholds[k];
        if (v !== undefined && v !== null) {
          const num = Number(v);
          if (!Number.isFinite(num) || num < 0 || num > 100) {
            throw new HttpError(400, `Invalid coverageThresholds.${k}: expected number between 0 and 100`);
          }
          coverageThresholds[k] = num;
        }
      }
    }

    return {
      targets,
      changedFiles,
      changed: Boolean(payload.changed),
      since,
      full: Boolean(payload.full),
      hybrid: typeof payload.hybrid === 'boolean' ? payload.hybrid : undefined,
      hybridParallel: typeof payload.hybridParallel === 'boolean' ? payload.hybridParallel : undefined,
      coverage: typeof payload.coverage === 'boolean' ? payload.coverage : (coverageThresholds && Object.keys(coverageThresholds).length > 0 ? true : undefined),
      coverageThresholds,
      grep: payload.grep !== undefined ? payload.grep : undefined,
      bail: payload.bail !== undefined ? Boolean(payload.bail) : undefined,
      repeat: payload.repeat !== undefined ? Number(payload.repeat) : undefined,
      overlay,
    };
  }

  async #performRun(req) {
    const t0 = performance.now();
    const runSeq = ++this.stats.totalRuns;
    const { targets, full, overlay } = req;
    const prevHybrid = this.runner.config.hybrid;
    const prevHybridParallel = this.runner.config.hybridParallel;
    const prevCoverage = this.runner.config.coverage;
    const prevCoverageThresholds = this.runner.config.coverageThresholds;

    if (typeof req.hybrid === 'boolean') {
      this.runner.config.hybrid = req.hybrid;
    }
    if (typeof req.hybridParallel === 'boolean') {
      this.runner.config.hybridParallel = req.hybridParallel;
    }
    if (typeof req.coverage === 'boolean') {
      this.runner.config.coverage = req.coverage;
    }
    if (req.coverageThresholds) {
      this.runner.config.coverageThresholds = {
        ...(prevCoverageThresholds || {}),
        ...req.coverageThresholds,
      };
    }

    if (overlay) {
      this.stats.totalRemoteOverlayRuns += 1;
    }

    try {
      // Resolve changed files from explicit payload, overlay keys, or local git diff (`since` / `changed`)
      const changedSet = new Set(req.changedFiles);
      if (overlay) {
        for (const fp of Object.keys(overlay.files)) changedSet.add(fp);
        for (const del of overlay.deleted) changedSet.add(del);
      }
      if (!overlay && (req.since || req.changed)) {
        const gitChanged = detectGitChangedFiles(this.config.rootDir, req.since || null);
        for (const rel of gitChanged) {
          changedSet.add(path.resolve(this.config.rootDir, rel));
        }
      }

      const absChanged = Array.from(changedSet);
      // Only invalidate disk source caches when real disk files changed (not ephemeral remote overlays)
      if (!overlay && absChanged.length > 0) {
        this.runner.invalidateFiles(absChanged);
      }

      const hasLockOrConfigChange = absChanged.some((f) => FULL_INVALIDATION_BASENAMES.has(path.basename(f)));
      let effectiveTargets = targets;
      let incremental = false;
      let impactedFiles = [];

      const overlayFilesMap = overlay ? overlay.files : null;
      const overlayDeletedSet = overlay ? new Set(overlay.deleted) : null;
      const existsInView = (fp) => {
        if (overlayDeletedSet?.has(fp)) return false;
        if (overlayFilesMap && Object.prototype.hasOwnProperty.call(overlayFilesMap, fp)) return true;
        return fs.existsSync(fp);
      };

      if (!full && !hasLockOrConfigChange && absChanged.length > 0 && this.runner.fileCatalog.size > 0) {
        const impactedSet = new Set();
        for (const changedPath of absChanged) {
          for (const tf of this.runner.getImpactedTestFiles(changedPath)) {
            if (existsInView(tf)) impactedSet.add(tf);
          }
          // Include newly added / edited test files directly (even if they exist only in remote CoW overlay)
          if (TEST_FILE_PATTERN.test(changedPath) && existsInView(changedPath)) {
            impactedSet.add(changedPath);
          }
        }

        // If user also passed explicit target dirs/files, intersect with targets
        if (targets.length > 0) {
          const allowed = new Set(
            discoverTestFiles(targets, this.runner.config, { overlay }).map((e) => e.filePath)
          );
          for (const tf of Array.from(impactedSet)) {
            if (!allowed.has(tf)) impactedSet.delete(tf);
          }
        }

        impactedFiles = Array.from(impactedSet);
        incremental = true;
        this.stats.totalIncrementalRuns += 1;

        if (impactedFiles.length === 0) {
          const daemonWallMs = Number((performance.now() - t0).toFixed(2));
          this.stats.lastRunAt = Date.now();
          return {
            ok: true,
            summary: {
              totalFiles: 0,
              passedFiles: 0,
              failedFiles: 0,
              totalTests: 0,
              passedTests: 0,
              failedTests: 0,
              skippedTests: 0,
              todoTests: 0,
              leakedHandleTests: 0,
              evictedFiles: 0,
            },
            files: [],
            telemetry: null,
            coverage: null,
            config: sanitizePublicConfig(this.runner.config),
            daemon: {
              pid: process.pid,
              runSeq,
              daemonWallMs,
              incremental: true,
              changedFiles: absChanged.map((f) => path.relative(this.config.rootDir, f)),
              impactedFiles: 0,
              catalogFiles: this.runner.fileCatalog.size,
              ...(overlay ? { remoteOverlay: overlay.stats } : {}),
              note: 'No test files impacted by changed files.',
            },
          };
        }

        effectiveTargets = impactedFiles;
      }

      const runOverrides = {
        grep: req.grep,
        bail: req.bail,
        repeat: req.repeat,
      };

      const result = await this.runner.run(effectiveTargets, { runOverrides, overlay });
      const totalExec = result.summary?.totalFiles || 0;
      this.stats.totalFilesExecuted += totalExec;
      if (result.hybrid?.enabled) {
        this.stats.totalFastFilesExecuted += result.hybrid.fastFiles || 0;
        this.stats.totalHeavyFilesExecuted += result.hybrid.heavyFiles || 0;
      } else {
        this.stats.totalFastFilesExecuted += totalExec;
      }
      this.stats.lastRunAt = Date.now();
      const daemonWallMs = Number((performance.now() - t0).toFixed(2));
      const lcov = result.coverage ? formatLcovReport(result.coverage) : undefined;

      return {
        ...result,
        ...(lcov ? { lcov } : {}),
        config: sanitizePublicConfig(result.config || this.runner.config),
        daemon: {
          pid: process.pid,
          runSeq,
          daemonWallMs,
          incremental,
          changedFiles: absChanged.map((f) => path.relative(this.config.rootDir, f)),
          impactedFiles: incremental ? impactedFiles.length : result.summary?.totalFiles || 0,
          catalogFiles: this.runner.fileCatalog.size,
          ...(overlay ? { remoteOverlay: overlay.stats } : {}),
        },
      };
    } finally {
      this.runner.config.hybrid = prevHybrid;
      this.runner.config.hybridParallel = prevHybridParallel;
      this.runner.config.coverage = prevCoverage;
      this.runner.config.coverageThresholds = prevCoverageThresholds;
    }
  }

  getReadiness() {
    const pool = this.runner?.getPoolStatus()?.pool || null;
    const isolates = pool?.isolates || [];
    const readyIsolates = isolates.filter((i) => i.ready && !i.terminating).length;
    const ready = !this._closed && !this._draining && readyIsolates > 0;
    return {
      ok: ready,
      ready,
      draining: this._draining,
      readyIsolates,
      poolSize: pool?.poolSize || 0,
    };
  }

  getStatus() {
    const mem = process.memoryUsage();
    return {
      ok: true,
      pid: process.pid,
      rootDir: this.config.rootDir,
      uptimeMs: Date.now() - this.startedAt,
      draining: this._draining,
      address: this.listeningAddress,
      activeRuns: this._activeRuns,
      maxQueue: this.maxQueue,
      stats: { ...this.stats },
      hybridEnabled: Boolean(this.config.hybrid),
      environment: this.config.environment || 'node',
      autoConfigSources: this.config._autoConfigSources || [],
      transpiler: this.config.transpiler || 'native',
      memoryMb: {
        rss: Number((mem.rss / (1024 * 1024)).toFixed(1)),
        heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
      },
      runner: this.runner ? this.runner.getPoolStatus() : null,
    };
  }

  formatPrometheusMetrics() {
    const mem = process.memoryUsage();
    const runnerStatus = this.runner ? this.runner.getPoolStatus() : null;
    const pool = runnerStatus?.pool || null;
    const isolates = pool?.isolates || [];
    const readyCount = isolates.filter((i) => i.ready && !i.terminating).length;
    const busyCount = isolates.filter((i) => i.busy).length;

    const lines = [
      '# HELP edge_test_up 1 if the edge-test daemon is alive and not closed.',
      '# TYPE edge_test_up gauge',
      `edge_test_up ${this._closed ? 0 : 1}`,
      '# HELP edge_test_ready 1 if the warm V8 isolate pool is ready to accept test runs.',
      '# TYPE edge_test_ready gauge',
      `edge_test_ready ${this.getReadiness().ready ? 1 : 0}`,
      '# HELP edge_test_runs_total Total test runs executed by the daemon.',
      '# TYPE edge_test_runs_total counter',
      `edge_test_runs_total ${this.stats.totalRuns}`,
      '# HELP edge_test_incremental_runs_total Total incremental reverse-dependency runs executed.',
      '# TYPE edge_test_incremental_runs_total counter',
      `edge_test_incremental_runs_total ${this.stats.totalIncrementalRuns}`,
      '# HELP edge_test_remote_overlay_runs_total Total remote CoW overlay runs executed.',
      '# TYPE edge_test_remote_overlay_runs_total counter',
      `edge_test_remote_overlay_runs_total ${this.stats.totalRemoteOverlayRuns}`,
      '# HELP edge_test_files_executed_total Total test files executed across all runs.',
      '# TYPE edge_test_files_executed_total counter',
      `edge_test_files_executed_total ${this.stats.totalFilesExecuted}`,
      '# HELP edge_test_fast_files_executed_total Total test files executed on the warm V8 Isolate fast lane.',
      '# TYPE edge_test_fast_files_executed_total counter',
      `edge_test_fast_files_executed_total ${this.stats.totalFastFilesExecuted}`,
      '# HELP edge_test_heavy_files_executed_total Total test files routed to the Vitest/Jest/Node heavy lane.',
      '# TYPE edge_test_heavy_files_executed_total counter',
      `edge_test_heavy_files_executed_total ${this.stats.totalHeavyFilesExecuted}`,
      '# HELP edge_test_errors_total Total HTTP 5xx server errors.',
      '# TYPE edge_test_errors_total counter',
      `edge_test_errors_total ${this.stats.totalErrors}`,
      '# HELP edge_test_isolates_recycled_total Total warm V8 isolates rotated by rolling recycler.',
      '# TYPE edge_test_isolates_recycled_total counter',
      `edge_test_isolates_recycled_total ${this.stats.recycledIsolatesTotal}`,
      '# HELP edge_test_active_runs Currently executing runs.',
      '# TYPE edge_test_active_runs gauge',
      `edge_test_active_runs ${this._activeRuns}`,
      '# HELP edge_test_queued_requests Requests waiting in the run queue.',
      '# TYPE edge_test_queued_requests gauge',
      `edge_test_queued_requests ${this.stats.queuedRequests}`,
      '# HELP edge_test_isolates_pool_size Configured V8 isolate pool size.',
      '# TYPE edge_test_isolates_pool_size gauge',
      `edge_test_isolates_pool_size ${pool?.poolSize || 0}`,
      '# HELP edge_test_isolates_ready Number of warm ready V8 isolates.',
      '# TYPE edge_test_isolates_ready gauge',
      `edge_test_isolates_ready ${readyCount}`,
      '# HELP edge_test_isolates_busy Number of currently executing V8 isolates.',
      '# TYPE edge_test_isolates_busy gauge',
      `edge_test_isolates_busy ${busyCount}`,
      '# HELP edge_test_catalog_files Tracked test files in reverse dependency catalog.',
      '# TYPE edge_test_catalog_files gauge',
      `edge_test_catalog_files ${runnerStatus?.catalogFiles || 0}`,
      '# HELP edge_test_tracked_dependencies Tracked source dependency nodes in graph.',
      '# TYPE edge_test_tracked_dependencies gauge',
      `edge_test_tracked_dependencies ${runnerStatus?.trackedDependencies || 0}`,
      '# HELP edge_test_shared_bytecode_entries Coordinator shared L1 V8 bytecode cache entries.',
      '# TYPE edge_test_shared_bytecode_entries gauge',
      `edge_test_shared_bytecode_entries ${pool?.sharedBytecodeEntries || 0}`,
      '# HELP edge_test_shared_bytecode_bytes Coordinator shared L1 V8 bytecode cache bytes.',
      '# TYPE edge_test_shared_bytecode_bytes gauge',
      `edge_test_shared_bytecode_bytes ${pool?.sharedBytecodeBytes || 0}`,
      '# HELP edge_test_process_rss_bytes Resident set size of the daemon process in bytes.',
      '# TYPE edge_test_process_rss_bytes gauge',
      `edge_test_process_rss_bytes ${mem.rss}`,
      '# HELP edge_test_process_heap_used_bytes Coordinator V8 heap used in bytes.',
      '# TYPE edge_test_process_heap_used_bytes gauge',
      `edge_test_process_heap_used_bytes ${mem.heapUsed}`,
    ];
    return lines.join('\n') + '\n';
  }

  #isAuthorized(req) {
    if (!this.config.daemonToken) return true;
    return timingSafeBearerEqual(req.headers.authorization || '', this.config.daemonToken);
  }

  async #handleHttp(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const method = (req.method || 'GET').toUpperCase();
    const authorized = this.#isAuthorized(req);

    // Unauthenticated-safe Kubernetes / Cloud Run liveness & readiness probes (never leak sensitive paths)
    if (method === 'GET' && url.pathname === '/health') {
      const payload = {
        ok: !this._closed,
        status: this._draining ? 'draining' : 'ok',
        uptimeMs: Date.now() - this.startedAt,
      };
      if (authorized) {
        payload.pid = process.pid;
      }
      this.#sendJson(res, this._closed ? 503 : 200, payload);
      return;
    }

    if (method === 'GET' && url.pathname === '/ready') {
      const readiness = this.getReadiness();
      this.#sendJson(res, readiness.ready ? 200 : 503, readiness);
      return;
    }

    // All operational & execution endpoints strictly enforce Bearer token auth when configured
    if (!authorized) {
      this.#sendJson(res, 401, { ok: false, error: 'Unauthorized daemon request' });
      return;
    }

    if (method === 'GET' && url.pathname === '/status') {
      this.#sendJson(res, 200, this.getStatus());
      return;
    }

    if (method === 'GET' && url.pathname === '/metrics') {
      const body = this.formatPrometheusMetrics();
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (method === 'POST' && url.pathname === '/run') {
      const body = await readJsonBody(req, this.maxBodyBytes);
      const result = await this.executeRun(body || {});
      this.#sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && url.pathname === '/invalidate') {
      const body = await readJsonBody(req, this.maxBodyBytes);
      const rawFiles = Array.isArray(body?.files) ? body.files : [];
      const absFiles = rawFiles.map((f) => assertPathInsideRoot(this.config.rootDir, f, 'files'));
      this.runner?.invalidateFiles(absFiles);
      this.#sendJson(res, 200, { ok: true, invalidated: absFiles.length === 0 ? 'all' : absFiles.length });
      return;
    }

    if (method === 'POST' && url.pathname === '/recycle') {
      const body = await readJsonBody(req, this.maxBodyBytes);
      const recycled = await this.runner.rollingRecycle({
        force: body?.force !== false,
        minContexts: body?.minContexts ?? 0,
      });
      this.stats.recycledIsolatesTotal += recycled.length;
      this.#sendJson(res, 200, { ok: true, recycled });
      return;
    }

    if (method === 'POST' && url.pathname === '/shutdown') {
      this.#sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid });
      setTimeout(() => {
        this.close().catch(() => {});
      }, 20);
      return;
    }

    this.#sendJson(res, 404, { ok: false, error: `Unknown daemon endpoint: ${method} ${url.pathname}` });
  }

  #sendJson(res, statusCode, data) {
    if (res.writableEnded) return;
    const payload = JSON.stringify(data);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-store',
    });
    res.end(payload);
  }

  async close({ drainTimeoutMs = 10000 } = {}) {
    if (this._closed) return;
    this._draining = true;

    if (this._recycleTimer) {
      clearInterval(this._recycleTimer);
      this._recycleTimer = null;
    }

    // Stop accepting new connections and immediately drop idle HTTP Keep-Alive sockets
    const serverClosing = this.server
      ? new Promise((resolve) => this.server.close(() => resolve()))
      : Promise.resolve();
    if (this.server && typeof this.server.closeIdleConnections === 'function') {
      this.server.closeIdleConnections();
    }

    // Wait for in-flight run(s) to finish cleanly (bounded by drainTimeoutMs)
    if (this._activeRuns > 0 || this.stats.queuedRequests > 0) {
      await Promise.race([
        this._runChain.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, drainTimeoutMs)),
      ]);
    }

    this._closed = true;
    if (this.server && typeof this.server.closeAllConnections === 'function') {
      this.server.closeAllConnections();
    }
    await serverClosing;
    this.server = null;

    if (this.runner) {
      await this.runner.close();
      this.runner = null;
    }
    this.#removeMetaFile();
  }
}

export async function startDaemon(config, opts = {}) {
  const daemon = new EdgeDaemonServer(config);
  await daemon.start(opts);
  return daemon;
}

function readJsonBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new HttpError(413, `Request body exceeds ${maxBytes} byte limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new HttpError(400, `Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function detectGitChangedFiles(rootDir, sinceRef = null) {
  const changed = new Set();
  try {
    if (sinceRef) {
      const safeRef = assertSafeGitRef(sinceRef);
      const diffOut = execFileSync('git', ['diff', '--name-only', safeRef, '--'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const line of diffOut.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) changed.add(trimmed);
      }
    }
    const statusOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of statusOut.split('\n')) {
      if (line.length < 4) continue;
      const entry = line.slice(3).trim();
      const filePart = entry.includes(' -> ') ? entry.split(' -> ').pop() : entry;
      if (filePart) changed.add(filePart);
    }
  } catch {
    // Non-git directory or git unavailable
  }
  return Array.from(changed);
}
