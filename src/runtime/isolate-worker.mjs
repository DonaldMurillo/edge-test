import { parentPort, workerData } from 'node:worker_threads';
import v8 from 'node:v8';
import inspector from 'node:inspector';
import {
  attachControlBlock,
  ISOLATE_STATE,
  MSG,
  ERROR_CODES,
} from '../protocol.mjs';
import { BytecodeCache } from '../compiler/bytecode-cache.mjs';
import { createIsolatedRealm } from '../sandbox/realm.mjs';
import { createDomPool } from '../sandbox/dom-env.mjs';
import { IsolatedModuleLoader } from '../loader/module-loader.mjs';
import { createVendorCjsPool } from '../loader/vendor-pool.mjs';
import { clearResolverCaches } from '../loader/module-resolver.mjs';
import { MockRegistry } from './mock.mjs';
import { TestHarness, serializeError } from './test-harness.mjs';

/**
 * Bounded LRU Map so long-lived always-on daemon isolates never leak transformed source cache RAM.
 */
class BoundedSourceCache {
  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }
  set(key, val) {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.map.set(key, val);
  }
  delete(key) {
    return this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
  get size() {
    return this.map.size;
  }
}

/**
 * V8 Isolate Worker Runtime.
 *
 * Each worker_threads.Worker is a dedicated OS-thread-backed `v8::Isolate` with:
 *   - Hard V8 heap limits (`resourceLimits.maxOldGenerationSizeMb`)
 *   - Warm L1 V8 bytecode cache & bounded transformed TypeScript source cache
 *   - Warm pooled jsdom reset & stateless vendor CJS pool (`react`, `react-dom`, ...)
 *   - 5ms unref'd SAB Watchdog heartbeat & live memory watermark publisher
 *   - `v8.GCProfiler` telemetry (GC cycles, full mark-compact count, GC pause ms)
 *   - Optional `node:inspector` V8 Precise Coverage profiler
 *   - Sub-millisecond fresh `v8::Context` realm multiplexing per test file or per test
 */

const bootStartNs = process.hrtime.bigint();
const { isolateId, sab, config: baseConfig } = workerData;
const control = attachControlBlock(sab);

const bytecodeCache = new BytecodeCache({
  enabled: baseConfig.bytecodeCache !== false,
  diskEnabled: baseConfig.diskCache !== false,
  cacheDir: baseConfig.cacheDir,
});

// Shared bounded transformed TS/JS source cache inside this V8 Isolate
const sourceCache = new BoundedSourceCache(baseConfig.maxSourceCacheEntries || 2000);
// Warm isolate DOM pool (reuses & hard-resets heavy jsdom instances in <1ms)
const domPool = createDomPool({ maxUses: 128 });
// Warm isolate vendor CJS pool (compiles stateless react/react-dom/aria-query once per isolate)
const vendorPool = createVendorCjsPool();

// Optional V8 Inspector session for precise coverage
let inspectorSession = null;
let inspectorPost = null;

async function ensureCoverageStarted(enabled = baseConfig.coverage) {
  if (!enabled || inspectorSession) return;
  inspectorSession = new inspector.Session();
  inspectorSession.connect();
  inspectorPost = (method, params = {}) =>
    new Promise((resolve, reject) => {
      inspectorSession.post(method, params, (err, res) => (err ? reject(err) : resolve(res)));
    });
  await inspectorPost('Profiler.enable');
  await inspectorPost('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
}

function updateMemoryWatermarks() {
  const stats = v8.getHeapStatistics();
  control.setUsedHeapKb(Math.round(stats.used_heap_size / 1024));
  control.setExternalMemKb(Math.round(stats.external_memory / 1024));
  return stats;
}

// Lightweight heartbeat loop: stops immediately if user JS enters a sync infinite loop (`while(true){}`),
// enabling the Coordinator Watchdog to preemptively detect CPU stall and terminate/respawn this isolate.
const heartbeatTimer = setInterval(() => {
  control.touchHeartbeat(Date.now());
  updateMemoryWatermarks();
}, 5);
heartbeatTimer.unref();

/**
 * Execute one test file inside a fresh `v8::Context` realm (or one fresh realm per test in `isolation: 'test'`).
 */
async function executeFileJob(job) {
  const { jobId, filePath, relPath, directives = {}, effectiveConfig, overlay = null } = job;
  const runConfig = { ...baseConfig, ...effectiveConfig, ...directives };
  const isolationMode = runConfig.isolation || 'context';

  if (runConfig.coverage && !inspectorSession) {
    await ensureCoverageStarted(true);
  }

  const fileWallStartNs = process.hrtime.bigint();
  const fileCpuStart = process.threadCpuUsage();

  // Start V8 GC Profiler for Cloudflare-grade runtime metrics
  const gcProfiler = new v8.GCProfiler();
  let gcActive = false;
  try {
    gcProfiler.start();
    gcActive = true;
  } catch {
    gcActive = false;
  }

  control.clearCancel();
  control.setCpuLimitMs(runConfig.cpuLimitMs || 1000);
  control.setWallTimeoutMs(runConfig.fileTimeoutMs || 30000);
  control.setJobStartWallMs(Date.now());
  control.touchHeartbeat(Date.now());
  control.setState(ISOLATE_STATE.RUNNING);

  const dependencies = new Set([filePath]);
  let totalBootTimeUs = 0;
  let totalCompileTimeUs = 0;
  let totalModulesLoaded = 0;
  let contextsCreated = 0;
  let tests = [];
  let fileError = null;
  let fileConsole = [];

  try {
    if (isolationMode === 'test') {
      // Phase 1: Lightweight discovery pass in a fresh context to enumerate test indices
      const discovered = await runInFreshContext({
        filePath,
        relPath,
        runConfig,
        dependencies,
        overlay,
        dryDiscoverOnly: true,
      });
      totalBootTimeUs += discovered.bootTimeUs;
      totalCompileTimeUs += discovered.compileTimeUs;
      totalModulesLoaded += discovered.modulesLoaded;
      contextsCreated += 1;

      if (discovered.loadError) {
        fileError = discovered.loadError;
        fileConsole = discovered.consoleEntries;
      } else {
        // Phase 2: Execute EACH individual test inside its OWN brand-new v8::Context realm!
        for (const item of discovered.discoveredTests) {
          if (control.isCancelRequested()) {
            throw makeCancelledError();
          }
          const single = await runInFreshContext({
            filePath,
            relPath,
            runConfig,
            dependencies,
            overlay,
            onlyIndex: item.index,
            jobId,
          });
          totalBootTimeUs += single.bootTimeUs;
          totalCompileTimeUs += single.compileTimeUs;
          totalModulesLoaded += single.modulesLoaded;
          contextsCreated += 1;
          if (single.loadError) {
            tests.push({
              name: item.name,
              fullName: item.fullName,
              status: 'failed',
              wallTimeUs: 0,
              cpuTimeUs: 0,
              error: single.loadError,
              diagnostics: [],
              console: single.consoleEntries,
              leakedHandles: null,
            });
          } else {
            tests.push(...single.tests);
          }
        }
      }
    } else {
      // Standard Cloudflare Realm Multiplexing: 1 fresh v8::Context per test file
      // (with optional transactional storage snapshot/rollback between tests)
      const outcome = await runInFreshContext({
        filePath,
        relPath,
        runConfig,
        dependencies,
        overlay,
        onlyIndex: null,
        jobId,
      });
      totalBootTimeUs += outcome.bootTimeUs;
      totalCompileTimeUs += outcome.compileTimeUs;
      totalModulesLoaded += outcome.modulesLoaded;
      contextsCreated += 1;
      tests = outcome.tests;
      fileError = outcome.loadError;
      fileConsole = outcome.consoleEntries;
    }
  } catch (err) {
    fileError = serializeError(err);
  }

  let gcTimeMs = 0;
  let gcCycles = 0;
  let fullGcCount = 0;
  if (gcActive) {
    try {
      const profile = gcProfiler.stop();
      if (profile?.statistics) {
        gcCycles = profile.statistics.length;
        for (const stat of profile.statistics) {
          gcTimeMs += (stat.cost || 0) / 1000;
          if (stat.gcType === 'MarkSweepCompact') fullGcCount += 1;
        }
      }
    } catch {
      // ignore GCProfiler stop errors
    }
  }

  const heapStats = updateMemoryWatermarks();
  const wallTimeUs = Number(process.hrtime.bigint() - fileWallStartNs) / 1000;
  const cpuDelta = process.threadCpuUsage(fileCpuStart);
  const cpuTimeUs = cpuDelta.user + cpuDelta.system;

  control.setActiveFlags(0);
  control.setState(ISOLATE_STATE.IDLE);
  control.touchHeartbeat(Date.now());

  return {
    type: MSG.FILE_RESULT,
    jobId,
    isolateId,
    filePath,
    relPath,
    isolationMode,
    tests,
    fileError,
    console: fileConsole,
    dependencies: Array.from(dependencies),
    metrics: {
      wallTimeUs,
      cpuTimeUs,
      bootTimeUs: totalBootTimeUs,
      compileTimeUs: totalCompileTimeUs,
      modulesLoaded: totalModulesLoaded,
      contextsCreated,
      gcTimeMs,
      gcCycles,
      fullGcCount,
      heapUsedMb: heapStats.used_heap_size / (1024 * 1024),
      heapLimitMb: heapStats.heap_size_limit / (1024 * 1024),
      externalMemMb: heapStats.external_memory / (1024 * 1024),
      cacheStats: bytecodeCache.getStats(),
      contextsRunTotal: control.getContextsRun(),
    },
  };
}

async function runInFreshContext({
  filePath,
  relPath,
  runConfig,
  dependencies,
  overlay = null,
  dryDiscoverOnly = false,
  onlyIndex = null,
  jobId = null,
}) {
  const allowPools = runConfig.isolation !== 'test';
  const useDomPool = allowPools && runConfig.domPool !== false;
  const useVendorPool = allowPools && runConfig.vendorPool !== false;
  const envKind = runConfig.environment || 'node';
  // Host runtime initialization (e.g. cold `require('jsdom')` + DOM pool warm boot under V8 coverage)
  // is infrastructure overhead, not user test CPU burn — pause stall detection until realm is ready.
  control.setState(ISOLATE_STATE.BOOTING);
  let realm;
  try {
    realm = createIsolatedRealm({
      name: `edge-realm:${relPath}`,
      environment: envKind,
      baseUrl: runConfig.baseUrl || 'http://localhost:3000',
      cassetteDir: runConfig.cassetteDir || null,
      cassetteKey: relPath,
      rootDir: runConfig.rootDir,
      cwd: runConfig.rootDir,
      fsMode: runConfig.fsMode,
      fsAllowedRoots: runConfig.fsAllowedRoots,
      network: runConfig.network,
      allowHosts: runConfig.allowHosts,
      frozenClock: runConfig.frozenClock,
      envPolicy: runConfig.envPolicy || 'sanitize',
      env: runConfig.env,
      captureConsole: runConfig.captureConsole,
      flakeJitterMs: runConfig.flakeJitterMs || 0,
      flakeSeed: runConfig.flakeSeed || 1,
      domPool: useDomPool ? domPool : null,
      onActivity: () => control.touchHeartbeat(Date.now()),
    });
  } finally {
    control.touchHeartbeat(Date.now());
    control.setState(ISOLATE_STATE.RUNNING);
  }

  if (overlay) {
    realm.vfs.applyOverlay(overlay);
  }

  control.incContextsRun();

  let loader = null;
  const mockRegistry = new MockRegistry({
    parentFilePath: filePath,
    onRegisterModuleMock: (spec, factory, parent) => loader?.registerMock(spec, factory, parent),
    onClearModuleMocks: () => loader?.clearMocks(),
  });

  const harness = new TestHarness({
    realm,
    mockRegistry,
    filePath,
    relPath,
    config: runConfig,
    onActiveFlags: (flags) => control.setActiveFlags(flags),
    onTestEvent: (testResult) => {
      if (jobId) {
        parentPort.postMessage({
          type: MSG.TEST_EVENT,
          jobId,
          isolateId,
          relPath,
          test: testResult,
        });
      }
    },
  });

  const api = harness.getApi();

  // Inject compile-time / define constants into this isolated v8::Context (e.g. __DEV__, __TEST__)
  if (runConfig.define && typeof runConfig.define === 'object') {
    for (const [k, v] of Object.entries(runConfig.define)) {
      realm.context[k] = v;
    }
  }

  // Inject test DSL globals if enabled
  if (runConfig.globals !== false) {
    Object.assign(realm.context, {
      describe: api.describe,
      suite: api.suite,
      it: api.it,
      test: api.test,
      expect: api.expect,
      assert: api.assert,
      expectTypeOf: api.expectTypeOf,
      onTestFinished: api.onTestFinished,
      before: api.before,
      after: api.after,
      beforeAll: api.beforeAll,
      afterAll: api.afterAll,
      beforeEach: api.beforeEach,
      afterEach: api.afterEach,
      mock: api.mock,
      vi: api.vi,
      vitest: api.vi,
      jest: api.vi,
      edge: api.edge,
    });
  }

  const activeVendorPool = useVendorPool ? vendorPool : null;
  loader = new IsolatedModuleLoader({
    realm,
    bytecodeCache,
    sourceCache,
    vendorPool: activeVendorPool,
    mockRegistry,
    envKind: realm.domEnv?.kind || envKind,
    alias: runConfig.alias || null,
    overlay,
    transformOptions: {
      transpiler: runConfig.transpiler || 'native',
      jsx: runConfig.jsx || 'automatic',
      jsxImportSource: runConfig.jsxImportSource || null,
      rootDir: runConfig.rootDir,
    },
    virtualExports: {
      'edge:test': api,
      'node:test': api.test,
      vitest: api,
      '@jest/globals': { ...api, jest: api.vi },
      expect: { default: api.expect, expect: api.expect },
      'edge:env': {
        env: realm.bindings.env,
        ctx: realm.ioContext.getExecutionContext(),
        KV: realm.bindings.kv,
        QUEUE: realm.bindings.queue,
        CACHE: realm.bindings.cache,
        SERVICES: realm.bindings.env.SERVICES,
      },
      'edge:mock': mockRegistry,
      'edge:clock': realm.clock,
      'edge:vfs': realm.vfs,
      'edge:fetch': realm.network,
    },
    onDependencyLoaded: (depPath) => dependencies.add(depPath),
    onCacheProduced: (format, contentHash, buf) => {
      parentPort.postMessage({
        type: MSG.CACHE_PRODUCED,
        isolateId,
        format,
        contentHash,
        cachedData: buf,
      });
    },
  });

  harness.onResetModules = () => {
    loader.esmCache.clear();
    loader.cjsCache.clear();
  };
  harness.onRequireActual = (spec) => {
    const savedMocks = new Map(loader.moduleMocks);
    loader.moduleMocks.clear();
    try {
      return loader.createRequire(filePath)(spec);
    } finally {
      loader.moduleMocks = savedMocks;
    }
  };
  harness.onImportActual = async (spec) => {
    const savedMocks = new Map(loader.moduleMocks);
    loader.moduleMocks.clear();
    try {
      const resolved = loader.resolveAbsolute(spec, filePath);
      if (resolved) return await loader.loadEntry(resolved);
      return loader.createRequire(filePath)(spec);
    } finally {
      loader.moduleMocks = savedMocks;
    }
  };
  harness.onIsolateModules = (fn) => {
    const prevEsm = new Map(loader.esmCache);
    const prevCjs = new Map(loader.cjsCache);
    loader.esmCache.clear();
    loader.cjsCache.clear();
    try {
      return fn();
    } finally {
      loader.esmCache = prevEsm;
      loader.cjsCache = prevCjs;
    }
  };
  harness.onIsolateModulesAsync = async (fn) => {
    const prevEsm = new Map(loader.esmCache);
    const prevCjs = new Map(loader.cjsCache);
    loader.esmCache.clear();
    loader.cjsCache.clear();
    try {
      return await fn();
    } finally {
      loader.esmCache = prevEsm;
      loader.cjsCache = prevCjs;
    }
  };

  if (
    (runConfig.define?.__CJS__ === true || (runConfig.transpiler && runConfig.transpiler !== 'native')) &&
    typeof realm.context.require === 'undefined'
  ) {
    realm.context.require = loader.createRequire(filePath);
  }

  let loadError = null;
  let tests = [];
  let discoveredTests = [];

  if (activeVendorPool) {
    activeVendorPool.setActiveRealm(realm, loader);
  }

  try {
    if (Array.isArray(runConfig.setupFiles)) {
      for (const setupFile of runConfig.setupFiles) {
        const absSetup = setupFile.startsWith('/') ? setupFile : `${runConfig.rootDir}/${setupFile}`;
        await loader.loadEntry(absSetup);
      }
    }
    await loader.loadEntry(filePath);
    if (dryDiscoverOnly) {
      discoveredTests = harness.collectTests();
    } else {
      tests = await harness.run({
        grep: runConfig.grep,
        onlyIndex,
      });
    }
  } catch (err) {
    loadError = serializeError(err);
  } finally {
    mockRegistry.restoreAll();
    if (activeVendorPool) {
      activeVendorPool.clearActiveRealm();
    }
    realm.dispose();
  }

  return {
    bootTimeUs: realm.bootTimeUs,
    compileTimeUs: loader.stats.compileTimeUs,
    modulesLoaded: loader.stats.modulesLoaded,
    loadError,
    tests,
    discoveredTests,
    consoleEntries: realm.consoleCapture.drain(),
  };
}

function makeCancelledError() {
  const err = new Error(`${ERROR_CODES.WALL_TIMEOUT}: Execution cancelled by Coordinator Watchdog`);
  err.code = ERROR_CODES.WALL_TIMEOUT;
  return err;
}

// Listen for Coordinator RPC messages
parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === MSG.PUT_CACHE) {
    bytecodeCache.set(msg.format, msg.contentHash, msg.cachedData, { persistDisk: false });
    return;
  }

  if (msg.type === MSG.INVALIDATE_CACHE) {
    const files = Array.isArray(msg.files) ? msg.files : [];
    if (files.length === 0) {
      sourceCache.clear();
    } else {
      for (const f of files) sourceCache.delete(f);
    }
    clearResolverCaches();
    return;
  }

  if (msg.type === MSG.RUN_FILE) {
    const result = await executeFileJob(msg);
    parentPort.postMessage(result);
    return;
  }

  if (msg.type === MSG.COLLECT_COVERAGE) {
    let scripts = [];
    if (inspectorPost) {
      try {
        const { result } = await inspectorPost('Profiler.takePreciseCoverage');
        scripts = result || [];
      } catch {
        scripts = [];
      }
    }
    parentPort.postMessage({
      type: MSG.COVERAGE_RESULT,
      isolateId,
      scripts,
    });
    return;
  }

  if (msg.type === MSG.SHUTDOWN) {
    clearInterval(heartbeatTimer);
    domPool.disposeAll();
    vendorPool.clear();
    if (inspectorSession) {
      try {
        inspectorSession.disconnect();
      } catch {
        // ignore
      }
    }
    process.exit(0);
  }
});

// Boot complete -> signal READY to Coordinator
(async () => {
  await ensureCoverageStarted();
  const bootMs = Number(process.hrtime.bigint() - bootStartNs) / 1e6;
  const heapStats = updateMemoryWatermarks();
  control.setState(ISOLATE_STATE.IDLE);
  control.touchHeartbeat(Date.now());
  parentPort.postMessage({
    type: MSG.READY,
    isolateId,
    bootMs,
    heapUsedMb: heapStats.used_heap_size / (1024 * 1024),
  });
})();
