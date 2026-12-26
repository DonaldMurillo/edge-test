/**
 * Cloudflare Workers-style Runtime Metrics & Edge Telemetry Aggregator.
 *
 * Collects:
 *   - Isolate Cold Boots (count, avg/max ms)
 *   - Warm Context Realm Boots (count, P50/P95/max microseconds)
 *   - Active CPU Time vs Wall Time quantiles (P50 / P90 / P99 / max)
 *   - V8 Heap usage, GC pause duration, GC cycles, Full Mark-Compact GC count
 *   - V8 Bytecode Cache hit rate & bytes served
 *   - Isolate evictions (OOM, CPU limit, wall timeout, memory pressure, max generations, cordon)
 *   - Per-isolate timeline spans for visual Gantt swimlane inspection
 */
export class EdgeTelemetry {
  constructor() {
    this.runStartMs = Date.now();
    this.runEndMs = null;

    this.isolateBoots = [];
    this.evictions = [];
    this.timeline = [];

    this.contextBootUs = [];
    this.testCpuMs = [];
    this.testWallMs = [];
    this.fileCpuMs = [];
    this.fileWallMs = [];

    this.totalContextsCreated = 0;
    this.totalModulesLoaded = 0;
    this.totalCompileMs = 0;
    this.totalGcMs = 0;
    this.totalGcCycles = 0;
    this.totalFullGcCount = 0;
    this.peakHeapMb = 0;
    this.peakExternalMb = 0;

    /** @type {Map<string, object>} */
    this.latestCacheByIsolate = new Map();
  }

  recordIsolateBoot(event) {
    this.isolateBoots.push({
      ...event,
      timestamp: Date.now(),
    });
    if (event.heapUsedMb > this.peakHeapMb) {
      this.peakHeapMb = event.heapUsedMb;
    }
  }

  recordEviction(event) {
    this.evictions.push({
      ...event,
      timestamp: Date.now(),
    });
  }

  recordFileExecution({ isolateId, relPath, isolationMode, startMs, endMs, status, metrics, tests, evictionReason = null }) {
    const m = metrics || {};
    const wallMs = (m.wallTimeUs || 0) / 1000;
    const cpuMs = (m.cpuTimeUs || 0) / 1000;

    this.fileWallMs.push(wallMs);
    this.fileCpuMs.push(cpuMs);
    this.totalContextsCreated += m.contextsCreated || 0;
    this.totalModulesLoaded += m.modulesLoaded || 0;
    this.totalCompileMs += (m.compileTimeUs || 0) / 1000;
    this.totalGcMs += m.gcTimeMs || 0;
    this.totalGcCycles += m.gcCycles || 0;
    this.totalFullGcCount += m.fullGcCount || 0;

    if ((m.contextsCreated || 0) > 0 && m.bootTimeUs > 0) {
      this.contextBootUs.push(m.bootTimeUs / m.contextsCreated);
    }
    if ((m.heapUsedMb || 0) > this.peakHeapMb) {
      this.peakHeapMb = m.heapUsedMb;
    }
    if ((m.externalMemMb || 0) > this.peakExternalMb) {
      this.peakExternalMb = m.externalMemMb;
    }
    if (m.cacheStats) {
      this.latestCacheByIsolate.set(isolateId, m.cacheStats);
    }

    for (const t of tests || []) {
      if (t.status === 'passed' || t.status === 'failed') {
        this.testWallMs.push((t.wallTimeUs || 0) / 1000);
        this.testCpuMs.push((t.cpuTimeUs || 0) / 1000);
      }
    }

    this.timeline.push({
      isolateId,
      relPath,
      isolationMode,
      startOffsetMs: Math.max(0, startMs - this.runStartMs),
      endOffsetMs: Math.max(0, endMs - this.runStartMs),
      durationMs: Math.max(0.01, endMs - startMs),
      wallMs,
      cpuMs,
      bootUs: m.bootTimeUs || 0,
      heapUsedMb: m.heapUsedMb || 0,
      status,
      evictionReason,
    });
  }

  finish() {
    this.runEndMs = Date.now();
    return this.getSummary();
  }

  getSummary() {
    const endMs = this.runEndMs || Date.now();
    const totalWallRunMs = Math.max(1, endMs - this.runStartMs);
    const totalActiveCpuMs = sum(this.fileCpuMs);

    // Aggregate bytecode cache metrics across all isolates
    let l1Hits = 0;
    let l2Hits = 0;
    let misses = 0;
    let bytesServed = 0;
    let bytesStored = 0;
    let rejected = 0;
    for (const st of this.latestCacheByIsolate.values()) {
      l1Hits += st.l1Hits || 0;
      l2Hits += st.l2Hits || 0;
      misses += st.misses || 0;
      bytesServed += st.bytesServed || 0;
      bytesStored += st.bytesStored || 0;
      rejected += st.rejected || 0;
    }
    const cacheLookups = l1Hits + l2Hits + misses;

    const coldBootMs = this.isolateBoots.map((b) => b.bootMs);
    const evictionsByReason = {};
    for (const ev of this.evictions) {
      evictionsByReason[ev.reason] = (evictionsByReason[ev.reason] || 0) + 1;
    }

    return {
      totalWallRunMs,
      totalActiveCpuMs: round2(totalActiveCpuMs),
      isolates: {
        coldBoots: this.isolateBoots.length,
        avgColdBootMs: round2(avg(coldBootMs)),
        maxColdBootMs: round2(max(coldBootMs)),
        evictionsTotal: this.evictions.length,
        evictionsByReason,
        evictions: this.evictions,
      },
      contexts: {
        totalCreated: this.totalContextsCreated,
        avgBootUs: round2(avg(this.contextBootUs)),
        p50BootUs: round2(quantile(this.contextBootUs, 0.5)),
        p95BootUs: round2(quantile(this.contextBootUs, 0.95)),
        maxBootUs: round2(max(this.contextBootUs)),
      },
      latency: {
        testCpuMs: quantiles(this.testCpuMs),
        testWallMs: quantiles(this.testWallMs),
        fileCpuMs: quantiles(this.fileCpuMs),
        fileWallMs: quantiles(this.fileWallMs),
      },
      memoryAndGc: {
        peakHeapMb: round2(this.peakHeapMb),
        peakExternalMb: round2(this.peakExternalMb),
        totalGcMs: round2(this.totalGcMs),
        gcCycles: this.totalGcCycles,
        fullGcCount: this.totalFullGcCount,
        gcShareOfCpuPct: totalActiveCpuMs > 0 ? round2((this.totalGcMs / totalActiveCpuMs) * 100) : 0,
      },
      bytecodeCache: {
        l1Hits,
        l2Hits,
        misses,
        rejected,
        hitRatePct: cacheLookups > 0 ? round2(((l1Hits + l2Hits) / cacheLookups) * 100) : 0,
        bytesServed,
        bytesStored,
        totalCompileMs: round2(this.totalCompileMs),
        modulesLoaded: this.totalModulesLoaded,
      },
      timeline: this.timeline,
    };
  }
}

function sum(arr) {
  let s = 0;
  for (const x of arr) s += x;
  return s;
}

function avg(arr) {
  return arr.length > 0 ? sum(arr) / arr.length : 0;
}

function max(arr) {
  let m = 0;
  for (const x of arr) if (x > m) m = x;
  return m;
}

function quantile(arr, q) {
  if (arr.length === 0) return 0;
  const sorted = arr.slice().sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

function quantiles(arr) {
  return {
    count: arr.length,
    p50: round2(quantile(arr, 0.5)),
    p90: round2(quantile(arr, 0.9)),
    p99: round2(quantile(arr, 0.99)),
    max: round2(max(arr)),
  };
}

function round2(n) {
  return Number((n || 0).toFixed(2));
}
