/**
 * Structured RPC protocol & SharedArrayBuffer Watchdog Control Block layout
 * shared between the Coordinator (main thread) and each V8 Isolate Worker.
 *
 * Mirrors Cloudflare workerd's isolate watchdog & control plane:
 *   - Coordinator writes dispatch metadata and reads live heartbeats + memory watermarks
 *     from shared memory without blocking on the worker's event loop.
 *   - If user test code enters a synchronous infinite loop (e.g. `while (true) {}`),
 *     the isolate's heartbeat stops advancing and the Coordinator detects CPU stall
 *     immediately and preemptively terminates & respawns the isolate.
 */

export const ISOLATE_STATE = Object.freeze({
  BOOTING: 0,
  IDLE: 1,
  RUNNING: 2,
  CANCELLING: 3,
  EVICTING: 4,
  DEAD: 5,
});

/**
 * 64-byte aligned SharedArrayBuffer layout per isolate slot:
 *   Int32 slots (offset in Int32 indices, 4 bytes each):
 *     [0] state           (ISOLATE_STATE)
 *     [1] generation      (monotonically incremented per dispatched file)
 *     [2] cancelRequested (0 = normal, 1 = graceful cancel requested)
 *     [3] activeFlags     (bitmask: bit 0 = running JS/test, bit 1 = in hook)
 *     [4] usedHeapKb      (V8 used_heap_size / 1024, written by isolate)
 *     [5] externalMemKb   (V8 external_memory / 1024, written by isolate)
 *     [6] contextsRun     (total contexts executed in this isolate lifetime)
 *     [7] reserved
 *   BigInt64 slots (offset in BigInt64 indices, 8 bytes each, starting at byte 32):
 *     [4] jobStartWallMs  (Date.now() when current job started)
 *     [5] lastHeartbeatMs (Date.now() last written by isolate event loop)
 *     [6] cpuLimitMs      (active CPU limit for current job)
 *     [7] wallTimeoutMs   (wall timeout for current job)
 */
export const SAB_BYTE_LENGTH = 64;

export const SAB_I32 = Object.freeze({
  STATE: 0,
  GENERATION: 1,
  CANCEL_REQUESTED: 2,
  ACTIVE_FLAGS: 3,
  USED_HEAP_KB: 4,
  EXTERNAL_MEM_KB: 5,
  CONTEXTS_RUN: 6,
});

export const SAB_I64 = Object.freeze({
  JOB_START_WALL_MS: 4,
  LAST_HEARTBEAT_MS: 5,
  CPU_LIMIT_MS: 6,
  WALL_TIMEOUT_MS: 7,
});

export const ERROR_CODES = Object.freeze({
  CPU_LIMIT: 'ERR_EDGE_CPU_LIMIT',
  WALL_TIMEOUT: 'ERR_EDGE_WALL_TIMEOUT',
  MEMORY_LIMIT: 'ERR_EDGE_MEMORY_LIMIT',
  ISOLATE_CRASHED: 'ERR_EDGE_ISOLATE_CRASHED',
  NETWORK_BLOCKED: 'ERR_EDGE_NETWORK_BLOCKED',
  FS_DENIED: 'ERR_EDGE_FS_DENIED',
  PROCESS_EXIT: 'ERR_EDGE_PROCESS_EXIT',
  LEAKED_HANDLES: 'ERR_EDGE_LEAKED_HANDLES',
});

export const MSG = Object.freeze({
  // Coordinator -> Isolate
  RUN_FILE: 'run_file',
  PUT_CACHE: 'put_cache',
  INVALIDATE_CACHE: 'invalidate_cache',
  COLLECT_COVERAGE: 'collect_coverage',
  SHUTDOWN: 'shutdown',

  // Isolate -> Coordinator
  READY: 'ready',
  TEST_EVENT: 'test_event',
  FILE_RESULT: 'file_result',
  CACHE_PRODUCED: 'cache_produced',
  COVERAGE_RESULT: 'coverage_result',
  METRICS_PULSE: 'metrics_pulse',
});

export function createControlBlock() {
  const sab = new SharedArrayBuffer(SAB_BYTE_LENGTH);
  const view = attachControlBlock(sab);
  view.setState(ISOLATE_STATE.BOOTING);
  view.touchHeartbeat(Date.now());
  return { sab, view };
}

export function attachControlBlock(sab) {
  const i32 = new Int32Array(sab);
  const i64 = new BigInt64Array(sab);

  return {
    sab,
    getState: () => Atomics.load(i32, SAB_I32.STATE),
    setState: (state) => Atomics.store(i32, SAB_I32.STATE, state),
    getGeneration: () => Atomics.load(i32, SAB_I32.GENERATION),
    nextGeneration: () => Atomics.add(i32, SAB_I32.GENERATION, 1) + 1,
    isCancelRequested: () => Atomics.load(i32, SAB_I32.CANCEL_REQUESTED) !== 0,
    requestCancel: () => Atomics.store(i32, SAB_I32.CANCEL_REQUESTED, 1),
    clearCancel: () => Atomics.store(i32, SAB_I32.CANCEL_REQUESTED, 0),
    getActiveFlags: () => Atomics.load(i32, SAB_I32.ACTIVE_FLAGS),
    setActiveFlags: (flags) => Atomics.store(i32, SAB_I32.ACTIVE_FLAGS, flags),
    getUsedHeapKb: () => Atomics.load(i32, SAB_I32.USED_HEAP_KB),
    setUsedHeapKb: (kb) => Atomics.store(i32, SAB_I32.USED_HEAP_KB, kb | 0),
    getExternalMemKb: () => Atomics.load(i32, SAB_I32.EXTERNAL_MEM_KB),
    setExternalMemKb: (kb) => Atomics.store(i32, SAB_I32.EXTERNAL_MEM_KB, kb | 0),
    getContextsRun: () => Atomics.load(i32, SAB_I32.CONTEXTS_RUN),
    incContextsRun: () => Atomics.add(i32, SAB_I32.CONTEXTS_RUN, 1) + 1,

    getJobStartWallMs: () => Number(Atomics.load(i64, SAB_I64.JOB_START_WALL_MS)),
    setJobStartWallMs: (ms) => Atomics.store(i64, SAB_I64.JOB_START_WALL_MS, BigInt(Math.trunc(ms))),
    getLastHeartbeatMs: () => Number(Atomics.load(i64, SAB_I64.LAST_HEARTBEAT_MS)),
    touchHeartbeat: (ms = Date.now()) => Atomics.store(i64, SAB_I64.LAST_HEARTBEAT_MS, BigInt(Math.trunc(ms))),
    getCpuLimitMs: () => Number(Atomics.load(i64, SAB_I64.CPU_LIMIT_MS)),
    setCpuLimitMs: (ms) => Atomics.store(i64, SAB_I64.CPU_LIMIT_MS, BigInt(Math.trunc(ms))),
    getWallTimeoutMs: () => Number(Atomics.load(i64, SAB_I64.WALL_TIMEOUT_MS)),
    setWallTimeoutMs: (ms) => Atomics.store(i64, SAB_I64.WALL_TIMEOUT_MS, BigInt(Math.trunc(ms))),
  };
}
