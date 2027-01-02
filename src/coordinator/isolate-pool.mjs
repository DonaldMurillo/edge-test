import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import {
  createControlBlock,
  ISOLATE_STATE,
  MSG,
  ERROR_CODES,
} from '../protocol.mjs';
import { IsolateWatchdog } from './watchdog.mjs';

const WORKER_SCRIPT = fileURLToPath(new URL('../runtime/isolate-worker.mjs', import.meta.url));

/**
 * Warm V8 Isolate Pool with Cloudflare Edge Scheduling & Fault Isolation:
 *   - Maintains `N` persistent OS-thread-backed `v8::Isolate` workers with hard
 *     V8 heap limits (`maxOldGenerationSizeMb`).
 *   - Routes test files using consistent-hash directory affinity (maximizing L1
 *     V8 bytecode cache locality) with automatic work-stealing across idle isolates.
 *   - Broadcasts newly compiled V8 bytecode across warm sibling isolates.
 *   - Spawns dedicated single-use "Trust Cordon" isolates for `isolation: 'isolate'`
 *     or custom per-file `@edge-memory-limit` directives.
 *   - On OOM, Watchdog CPU kill, wall timeout, or crash: isolates failure to the
 *     offending test file and immediately respawns a fresh replacement isolate.
 */
export class IsolatePool {
  constructor(config, { telemetry = null, onTestEvent = null, onFileResult = null } = {}) {
    this.config = config;
    this.telemetry = telemetry;
    this.onTestEvent = onTestEvent;
    this.onFileResult = onFileResult;

    this.size = Math.max(1, config.isolates || 1);
    this.closed = false;
    this._nextIsolateSeq = 1;
    this._nextJobSeq = 1;

    /** @type {Array<object>} */
    this.slots = [];
    this.pendingBoots = new Set();
    /** @type {Set<object>} */
    this.cordonSlots = new Set();
    /** @type {Array<object>} */
    this.queue = [];
    /** @type {Map<string, { format: string, contentHash: string, cachedData: Buffer }>} */
    this.sharedBytecode = new Map();
    this.sharedBytecodeBytes = 0;
    this.maxSharedBytecodeEntries = Math.max(64, Number(config.maxSharedBytecodeEntries) || 2000);
    this.maxSharedBytecodeBytes = Math.max(4 * 1024 * 1024, Number(config.maxSharedBytecodeBytes) || 64 * 1024 * 1024);
    /** @type {Array<object>} */
    this.collectedCoverage = [];

    this._bailed = false;
    this._drainResolvers = [];

    this.watchdog = new IsolateWatchdog({
      intervalMs: config.watchdogIntervalMs || 10,
      onViolation: (slot, violation) => this.#handleWatchdogViolation(slot, violation),
    });
  }

  #putSharedBytecode(cacheKey, entry) {
    if (this.sharedBytecode.has(cacheKey)) {
      const prev = this.sharedBytecode.get(cacheKey);
      this.sharedBytecodeBytes -= prev.cachedData.byteLength;
      this.sharedBytecode.delete(cacheKey);
    }
    const size = entry.cachedData.byteLength;
    while (
      this.sharedBytecode.size > 0 &&
      (this.sharedBytecode.size >= this.maxSharedBytecodeEntries ||
        this.sharedBytecodeBytes + size > this.maxSharedBytecodeBytes)
    ) {
      const oldestKey = this.sharedBytecode.keys().next().value;
      const oldestVal = this.sharedBytecode.get(oldestKey);
      this.sharedBytecode.delete(oldestKey);
      this.sharedBytecodeBytes = Math.max(0, this.sharedBytecodeBytes - (oldestVal?.cachedData?.byteLength || 0));
    }
    this.sharedBytecode.set(cacheKey, entry);
    this.sharedBytecodeBytes += size;
  }

  /**
   * Pre-warm the pool of V8 Isolates in parallel.
   */
  async start() {
    const boots = [];
    for (let i = 0; i < this.size; i += 1) {
      boots.push(this.#spawnPoolSlot(i));
    }
    await Promise.all(boots);
  }

  /**
   * Enqueue a batch of test file descriptors and resolve when all finish.
   */
  async runFiles(fileEntries, { overlay = null } = {}) {
    this._bailed = false;
    if (fileEntries.length === 0) return [];

    const results = new Array(fileEntries.length);
    const promises = fileEntries.map((entry, idx) =>
      this.enqueueFile(entry, { overlay }).then((res) => {
        results[idx] = res;
        return res;
      })
    );
    await Promise.all(promises);
    return results;
  }

  enqueueFile(entry, { overlay = null } = {}) {
    return new Promise((resolve) => {
      const effectiveConfig = {
        ...this.config,
        ...entry.directives,
      };
      const needsCordon =
        effectiveConfig.isolation === 'isolate' ||
        (entry.directives?.memoryLimitMb && entry.directives.memoryLimitMb !== this.config.memoryLimitMb);

      const job = {
        jobId: `job_${this._nextJobSeq++}`,
        filePath: entry.filePath,
        relPath: entry.relPath,
        affinityKey: entry.affinityKey || path.dirname(entry.relPath),
        directives: entry.directives || {},
        effectiveConfig,
        overlay,
        needsCordon,
        resolve,
        enqueuedAt: Date.now(),
      };

      if (needsCordon) {
        this.#runInCordonIsolate(job);
      } else {
        this.queue.push(job);
        this.#dispatch();
      }
    });
  }

  async #spawnPoolSlot(slotIndex, reason = 'initial_boot') {
    const id = `iso-${this._nextIsolateSeq++}`;
    const memoryLimitMb = this.config.memoryLimitMb || 128;
    const boot = this.#createWorkerSlot({
      id,
      slotIndex,
      memoryLimitMb,
      isCordon: false,
      reason,
    });
    this.pendingBoots.add(boot);
    try {
      const slot = await boot;
      this.slots[slotIndex] = slot;
      this.#dispatch();
      return slot;
    } finally {
      this.pendingBoots.delete(boot);
    }
  }

  #createWorkerSlot({ id, slotIndex, memoryLimitMb, isCordon, reason }) {
    return new Promise((resolve, reject) => {
      const spawnStartNs = process.hrtime.bigint();
      const { sab, view: control } = createControlBlock();
      const maxOldGen = Math.max(16, Math.round(memoryLimitMb));
      const maxYoungGen = Math.max(8, Math.min(32, Math.floor(maxOldGen / 4)));

      const worker = new Worker(WORKER_SCRIPT, {
        workerData: {
          isolateId: id,
          sab,
          config: this.config,
        },
        execArgv: ['--experimental-vm-modules', '--no-warnings'],
        resourceLimits: {
          maxOldGenerationSizeMb: maxOldGen,
          maxYoungGenerationSizeMb: maxYoungGen,
          codeRangeSizeMb: 64,
          stackSizeMb: 4,
        },
      });

      const slot = {
        id,
        slotIndex,
        isCordon,
        memoryLimitMb: maxOldGen,
        worker,
        control,
        ready: false,
        busy: false,
        terminating: false,
        activeJob: null,
        jobStartedMs: 0,
        cancelRequestedAt: 0,
        affinityKeys: new Set(),
        pendingCoverageResolve: null,
      };

      this.watchdog.register(slot);

      worker.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === MSG.READY) {
          slot.ready = true;
          const coldBootMs = Number(process.hrtime.bigint() - spawnStartNs) / 1e6;
          this.telemetry?.recordIsolateBoot({
            isolateId: id,
            bootMs: coldBootMs,
            workerInitMs: msg.bootMs,
            heapUsedMb: msg.heapUsedMb,
            reason,
            isCordon,
          });
          // Seed newly booted isolate with Coordinator's already-warm bytecode cache
          for (const [key, entry] of this.sharedBytecode) {
            worker.postMessage({
              type: MSG.PUT_CACHE,
              format: entry.format,
              contentHash: entry.contentHash,
              cachedData: entry.cachedData,
            });
          }
          resolve(slot);
          return;
        }

        if (msg.type === MSG.CACHE_PRODUCED) {
          const cacheKey = `${msg.format}:${msg.contentHash}`;
          if (!this.sharedBytecode.has(cacheKey)) {
            const buf = Buffer.from(msg.cachedData);
            this.#putSharedBytecode(cacheKey, {
              format: msg.format,
              contentHash: msg.contentHash,
              cachedData: buf,
            });
            // Broadcast warm bytecode to other ready isolates
            for (const sibling of this.slots) {
              if (sibling && sibling.ready && !sibling.terminating && sibling.id !== slot.id) {
                sibling.worker.postMessage({
                  type: MSG.PUT_CACHE,
                  format: msg.format,
                  contentHash: msg.contentHash,
                  cachedData: buf,
                });
              }
            }
          }
          return;
        }

        if (msg.type === MSG.TEST_EVENT) {
          if (this.onTestEvent) this.onTestEvent(msg);
          return;
        }

        if (msg.type === MSG.COVERAGE_RESULT) {
          if (Array.isArray(msg.scripts) && msg.scripts.length > 0) {
            this.collectedCoverage.push(...msg.scripts);
          }
          if (slot.pendingCoverageResolve) {
            const done = slot.pendingCoverageResolve;
            slot.pendingCoverageResolve = null;
            done();
          }
          return;
        }

        if (msg.type === MSG.FILE_RESULT) {
          this.#handleFileResult(slot, msg);
        }
      });

      worker.on('error', (err) => {
        if (!slot.ready) {
          this.watchdog.unregister(slot);
          reject(err);
          return;
        }
        const isOom =
          err?.code === 'ERR_WORKER_OUT_OF_MEMORY' ||
          /out of memory|heap limit/i.test(err?.message || '');
        this.#handleIsolateFailure(slot, {
          reason: isOom ? 'oom' : 'crash',
          code: isOom ? ERROR_CODES.MEMORY_LIMIT : ERROR_CODES.ISOLATE_CRASHED,
          message: isOom
            ? `${ERROR_CODES.MEMORY_LIMIT}: V8 Isolate ${slot.id} hit hard heap ceiling (${slot.memoryLimitMb} MB): ${err.message}`
            : `${ERROR_CODES.ISOLATE_CRASHED}: V8 Isolate ${slot.id} crashed: ${err.message}`,
          stack: err?.stack || '',
        });
      });

      worker.on('exit', (exitCode) => {
        this.watchdog.unregister(slot);
        if (!slot.terminating && exitCode !== 0 && slot.activeJob) {
          this.#handleIsolateFailure(slot, {
            reason: 'crash',
            code: ERROR_CODES.ISOLATE_CRASHED,
            message: `${ERROR_CODES.ISOLATE_CRASHED}: V8 Isolate ${slot.id} exited unexpectedly with code ${exitCode}`,
            stack: '',
          });
        }
      });
    });
  }

  async #runInCordonIsolate(job) {
    const id = `cordon-${this._nextIsolateSeq++}`;
    const memoryLimitMb = job.effectiveConfig.memoryLimitMb || this.config.memoryLimitMb || 128;
    let slot;
    try {
      slot = await this.#createWorkerSlot({
        id,
        slotIndex: -1,
        memoryLimitMb,
        isCordon: true,
        reason: 'trust_cordon',
      });
    } catch (err) {
      const synthetic = this.#buildErrorResult(job, id, {
        code: ERROR_CODES.ISOLATE_CRASHED,
        message: `Failed to boot dedicated isolate ${id}: ${err.message}`,
      });
      this.#finishJob(job, synthetic);
      return;
    }

    this.cordonSlots.add(slot);
    this.#sendJobToSlot(slot, job);
  }

  #dispatch() {
    if (this.closed || this.queue.length === 0) return;

    for (const slot of this.slots) {
      if (!slot || !slot.ready || slot.busy || slot.terminating) continue;
      if (this.queue.length === 0) break;

      if (this._bailed) {
        // Drain remaining queued jobs as skipped on --bail
        while (this.queue.length > 0) {
          const skipped = this.queue.shift();
          this.#finishJob(skipped, {
            jobId: skipped.jobId,
            isolateId: 'bailed',
            filePath: skipped.filePath,
            relPath: skipped.relPath,
            isolationMode: skipped.effectiveConfig.isolation,
            tests: [],
            fileError: null,
            console: [],
            dependencies: [],
            bailed: true,
            metrics: emptyMetrics(),
          });
        }
        return;
      }

      // Consistent-hash affinity lookup: prefer a job whose directory cluster
      // already has warm bytecode in this isolate; otherwise work-steal from front.
      let pickIdx = this.queue.findIndex((j) => slot.affinityKeys.has(j.affinityKey));
      if (pickIdx === -1) pickIdx = 0;

      const [job] = this.queue.splice(pickIdx, 1);
      this.#sendJobToSlot(slot, job);
    }
  }

  #sendJobToSlot(slot, job) {
    slot.busy = true;
    slot.activeJob = job;
    slot.jobStartedMs = Date.now();
    slot.affinityKeys.add(job.affinityKey);
    slot.control.nextGeneration();

    slot.worker.postMessage({
      type: MSG.RUN_FILE,
      jobId: job.jobId,
      filePath: job.filePath,
      relPath: job.relPath,
      directives: job.directives,
      overlay: job.overlay || null,
      effectiveConfig: {
        environment: job.effectiveConfig.environment,
        baseUrl: job.effectiveConfig.baseUrl,
        cassetteDir: job.effectiveConfig.cassetteDir,
        isolation: job.effectiveConfig.isolation,
        isolatedStoragePerTest: job.effectiveConfig.isolatedStoragePerTest,
        cpuLimitMs: job.effectiveConfig.cpuLimitMs,
        timeoutMs: job.effectiveConfig.timeoutMs,
        fileTimeoutMs: job.effectiveConfig.fileTimeoutMs,
        memoryLimitMb: job.effectiveConfig.memoryLimitMb,
        fsMode: job.effectiveConfig.fsMode,
        fsAllowedRoots: job.effectiveConfig.fsAllowedRoots,
        network: job.effectiveConfig.network,
        allowHosts: job.effectiveConfig.allowHosts,
        envPolicy: job.effectiveConfig.envPolicy,
        frozenClock: job.effectiveConfig.frozenClock,
        strictTimers: job.effectiveConfig.strictTimers,
        globals: job.effectiveConfig.globals,
        define: job.effectiveConfig.define,
        alias: job.effectiveConfig.alias,
        setupFiles: job.effectiveConfig.setupFiles,
        grep: job.effectiveConfig.grep,
        captureConsole: job.effectiveConfig.captureConsole,
        coverage: Boolean(job.effectiveConfig.coverage),
        updateSnapshots: Boolean(job.effectiveConfig.updateSnapshots),
        forbidOnly: Boolean(job.effectiveConfig.forbidOnly),
        passWithNoTests: Boolean(job.effectiveConfig.passWithNoTests),
        flakeJitterMs: Number(job.effectiveConfig.flakeJitterMs) || 0,
        flakeSeed: Number(job.effectiveConfig.flakeSeed) || 1,
        domPool: job.effectiveConfig.domPool,
        vendorPool: job.effectiveConfig.vendorPool,
      },
    });
  }

  async #handleFileResult(slot, msg) {
    const job = slot.activeJob;
    if (!job || job.jobId !== msg.jobId) return;

    const endMs = Date.now();
    const startMs = slot.jobStartedMs;
    slot.activeJob = null;
    slot.busy = false;

    const failed =
      Boolean(msg.fileError) || (msg.tests || []).some((t) => t.status === 'failed');

    this.telemetry?.recordFileExecution({
      isolateId: slot.id,
      relPath: msg.relPath,
      isolationMode: msg.isolationMode,
      startMs,
      endMs,
      status: failed ? 'failed' : 'passed',
      metrics: msg.metrics,
      tests: msg.tests || [],
    });

    if (failed && this.config.bail) {
      this._bailed = true;
    }

    // Handle dedicated Trust Cordon isolate disposal
    if (slot.isCordon) {
      this.cordonSlots.delete(slot);
      if (this.config.coverage) {
        await this.#collectSlotCoverage(slot);
      }
      slot.terminating = true;
      this.watchdog.unregister(slot);
      await slot.worker.terminate().catch(() => {});
      this.telemetry?.recordEviction({
        isolateId: slot.id,
        reason: 'cordon_complete',
        relPath: msg.relPath,
      });
      this.#finishJob(job, msg);
      return;
    }

    // Check Cloudflare-style proactive isolate recycling triggers:
    //   1. Soft memory watermark (e.g. >78% of 128 MB)
    //   2. Max context generations per isolate
    const heapRatio = (msg.metrics?.heapUsedMb || 0) / slot.memoryLimitMb;
    const contextsRun = msg.metrics?.contextsRunTotal || 0;
    const shouldRecycleMem = heapRatio >= (this.config.recycleMemoryThreshold || 0.78);
    const shouldRecycleGen =
      this.config.maxContextsPerIsolate > 0 && contextsRun >= this.config.maxContextsPerIsolate;

    this.#finishJob(job, msg);

    if (!this.closed && (shouldRecycleMem || shouldRecycleGen)) {
      const reason = shouldRecycleMem ? 'memory_pressure' : 'max_generations';
      await this.#recyclePoolSlot(slot, reason, msg.relPath);
    } else {
      this.#dispatch();
    }
  }

  async #handleWatchdogViolation(slot, violation) {
    await this.#handleIsolateFailure(slot, violation);
  }

  async #handleIsolateFailure(slot, failure) {
    const job = slot.activeJob;
    if (!job && slot.terminating) return;

    const startMs = slot.jobStartedMs || Date.now();
    const endMs = Date.now();
    slot.terminating = true;
    slot.activeJob = null;
    slot.busy = false;
    slot.control.setState(ISOLATE_STATE.EVICTING);

    this.watchdog.unregister(slot);
    await slot.worker.terminate().catch(() => {});

    this.telemetry?.recordEviction({
      isolateId: slot.id,
      reason: failure.reason,
      relPath: job?.relPath || null,
      detail: failure.message,
    });

    if (job) {
      const synthetic = this.#buildErrorResult(job, slot.id, failure, endMs - startMs);
      this.telemetry?.recordFileExecution({
        isolateId: slot.id,
        relPath: job.relPath,
        isolationMode: job.effectiveConfig.isolation,
        startMs,
        endMs,
        status: 'failed',
        metrics: synthetic.metrics,
        tests: [],
        evictionReason: failure.reason,
      });
      if (this.config.bail) this._bailed = true;
      this.#finishJob(job, synthetic);
    }

    if (slot.isCordon) {
      this.cordonSlots.delete(slot);
      return;
    }

    // Immediately respawn a fresh warm replacement V8 Isolate into this slot!
    if (!this.closed) {
      await this.#spawnPoolSlot(slot.slotIndex, `respawn_after_${failure.reason}`).catch(() => {});
    }
  }

  async #recyclePoolSlot(slot, reason, relPath) {
    slot.terminating = true;
    slot.control.setState(ISOLATE_STATE.EVICTING);
    if (this.config.coverage) {
      await this.#collectSlotCoverage(slot);
    }
    this.watchdog.unregister(slot);
    await slot.worker.terminate().catch(() => {});
    this.telemetry?.recordEviction({
      isolateId: slot.id,
      reason,
      relPath,
    });
    if (!this.closed) {
      await this.#spawnPoolSlot(slot.slotIndex, `recycle_${reason}`).catch(() => {});
    }
  }

  #buildErrorResult(job, isolateId, failure, wallMs = 0) {
    return {
      jobId: job.jobId,
      isolateId,
      filePath: job.filePath,
      relPath: job.relPath,
      isolationMode: job.effectiveConfig.isolation,
      tests: [],
      fileError: {
        name: 'EdgeIsolateError',
        code: failure.code || ERROR_CODES.ISOLATE_CRASHED,
        message: failure.message,
        stack: failure.stack || '',
      },
      console: [],
      dependencies: [job.filePath],
      evicted: true,
      evictionReason: failure.reason || 'crash',
      metrics: {
        ...emptyMetrics(),
        wallTimeUs: wallMs * 1000,
      },
    };
  }

  #finishJob(job, result) {
    if (this.onFileResult) this.onFileResult(result);
    job.resolve(result);
  }

  #collectSlotCoverage(slot) {
    return new Promise((resolve) => {
      if (!slot || !slot.ready) return resolve();
      const timer = setTimeout(() => {
        slot.pendingCoverageResolve = null;
        resolve();
      }, 1500);
      slot.pendingCoverageResolve = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        slot.worker.postMessage({ type: MSG.COLLECT_COVERAGE });
      } catch {
        clearTimeout(timer);
        slot.pendingCoverageResolve = null;
        resolve();
      }
    });
  }

  async collectAllCoverage() {
    if (!this.config.coverage) return [];
    const tasks = this.slots
      .filter((s) => s && s.ready && !s.terminating)
      .map((s) => this.#collectSlotCoverage(s));
    await Promise.all(tasks);
    return this.collectedCoverage;
  }

  /**
   * Invalidate compiled source caches across all warm isolates when files change on disk.
   */
  invalidateFiles(filePaths = []) {
    const absFiles = filePaths.map((p) => path.resolve(this.config.rootDir, p));
    for (const slot of this.slots) {
      if (slot && slot.ready && !slot.terminating) {
        try {
          slot.worker.postMessage({ type: MSG.INVALIDATE_CACHE, files: absFiles });
        } catch {
          // ignore
        }
      }
    }
    if (absFiles.length === 0) {
      this.sharedBytecode.clear();
      this.sharedBytecodeBytes = 0;
    }
  }

  /**
   * Cloudflare-style rolling isolate rotation for long-running daemons:
   * gracefully recycles idle isolates one-by-one when they exceed context/heap thresholds,
   * keeping L2 disk & Coordinator bytecode caches warm without stalling live runs.
   */
  async rollingRecycle({ minContexts = 50, heapThresholdRatio = 0.65, force = false } = {}) {
    const recycled = [];
    for (let i = 0; i < this.slots.length; i += 1) {
      const slot = this.slots[i];
      if (!slot || !slot.ready || slot.busy || slot.terminating || this.closed) continue;
      const contextsRun = slot.control.getContextsRun();
      const heapMb = slot.control.getUsedHeapKb() / 1024;
      const limitMb = slot.memoryLimitMb || this.config.memoryLimitMb || 128;
      const needsRecycle =
        force ||
        contextsRun >= minContexts ||
        (limitMb > 0 && heapMb / limitMb >= heapThresholdRatio);
      if (needsRecycle) {
        const oldId = slot.id;
        await this.#recyclePoolSlot(slot, force ? 'daemon_manual_recycle' : 'daemon_rolling_recycle', null);
        recycled.push({ oldId, newId: this.slots[i]?.id || null, contextsRun, heapMb: Number(heapMb.toFixed(1)) });
      }
    }
    return recycled;
  }

  /**
   * Live snapshot of every warm V8 Isolate slot for daemon health & status telemetry.
   */
  getStatus() {
    return {
      poolSize: this.size,
      queueDepth: this.queue.length,
      sharedBytecodeEntries: this.sharedBytecode.size,
      sharedBytecodeBytes: this.sharedBytecodeBytes,
      isolates: this.slots.filter(Boolean).map((slot) => ({
        id: slot.id,
        slotIndex: slot.slotIndex,
        ready: slot.ready,
        busy: slot.busy,
        terminating: slot.terminating,
        contextsRun: slot.control.getContextsRun(),
        heapUsedMb: Number((slot.control.getUsedHeapKb() / 1024).toFixed(2)),
        externalMemMb: Number((slot.control.getExternalMemKb() / 1024).toFixed(2)),
        memoryLimitMb: slot.memoryLimitMb,
      })),
    };
  }

  async close() {
    this.closed = true;
    // A replacement can be between construction and READY when the last
    // file finishes on a sibling worker. Include it in the shutdown snapshot.
    await Promise.allSettled(this.pendingBoots);
    this.watchdog.stop();

    const allSlots = [...this.slots.filter(Boolean), ...this.cordonSlots];
    await Promise.all(
      allSlots.map(async (slot) => {
        slot.terminating = true;
        try {
          slot.worker.postMessage({ type: MSG.SHUTDOWN });
        } catch {
          // ignore
        }
        await slot.worker.terminate().catch(() => {});
      })
    );
    this.slots = [];
    this.cordonSlots.clear();
  }
}

function emptyMetrics() {
  return {
    wallTimeUs: 0,
    cpuTimeUs: 0,
    bootTimeUs: 0,
    compileTimeUs: 0,
    modulesLoaded: 0,
    contextsCreated: 0,
    gcTimeMs: 0,
    gcCycles: 0,
    fullGcCount: 0,
    heapUsedMb: 0,
    heapLimitMb: 0,
    externalMemMb: 0,
    cacheStats: null,
    contextsRunTotal: 0,
  };
}
