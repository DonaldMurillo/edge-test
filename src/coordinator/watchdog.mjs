import { ISOLATE_STATE, ERROR_CODES } from '../protocol.mjs';

/**
 * High-resolution Coordinator Watchdog reading each isolate's 64-byte
 * SharedArrayBuffer Control Block.
 *
 * Mirrors Cloudflare workerd's IsolateLimitEnforcer:
 *   - Detects synchronous infinite loops (`while (true) {}`) by watching the
 *     isolate's 5ms event-loop heartbeat stall past `cpuLimitMs`.
 *   - Detects wall-clock hangs past `wallTimeoutMs` with graceful cancel +
 *     hard termination fallback.
 *   - Detects off-heap / combined memory limit breaches (`usedHeapKb + externalMemKb`)
 *     in addition to V8's native `maxOldGenerationSizeMb` OOM trap.
 */
export class IsolateWatchdog {
  constructor({ intervalMs = 10, onViolation }) {
    this.intervalMs = intervalMs;
    this.onViolation = onViolation;
    /** @type {Set<object>} */
    this.slots = new Set();
    this._timer = null;
  }

  register(slot) {
    this.slots.add(slot);
    this.#ensureRunning();
  }

  unregister(slot) {
    this.slots.delete(slot);
    if (this.slots.size === 0) {
      this.stop();
    }
  }

  #ensureRunning() {
    if (this._timer) return;
    this._timer = setInterval(() => this.#tick(), this.intervalMs);
    this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  #tick() {
    const now = Date.now();
    for (const slot of this.slots) {
      if (!slot.activeJob || slot.terminating) continue;
      const ctl = slot.control;
      const state = ctl.getState();
      if (state !== ISOLATE_STATE.RUNNING) continue;

      const lastHb = ctl.getLastHeartbeatMs();
      const jobStart = ctl.getJobStartWallMs();
      const cpuLimitMs = ctl.getCpuLimitMs();
      const wallTimeoutMs = ctl.getWallTimeoutMs();
      const stallMs = now - lastHb;
      const wallMs = now - jobStart;

      // 1. Check combined V8 heap + external off-heap memory limit
      const totalMemMb = (ctl.getUsedHeapKb() + ctl.getExternalMemKb()) / 1024;
      const memLimitMb = slot.memoryLimitMb;
      if (memLimitMb > 0 && totalMemMb > memLimitMb * 1.15) {
        slot.terminating = true;
        this.onViolation(slot, {
          reason: 'memory_limit',
          code: ERROR_CODES.MEMORY_LIMIT,
          message:
            `${ERROR_CODES.MEMORY_LIMIT}: Isolate ${slot.id} exceeded memory ceiling ` +
            `(${totalMemMb.toFixed(1)} MB > ${memLimitMb} MB limit). Isolate evicted and replaced.`,
        });
        continue;
      }

      // 2. Detect synchronous CPU infinite loop (event loop heartbeat stalled)
      // Give a small 45ms grace jitter above cpuLimitMs for GC/OS scheduling.
      if (cpuLimitMs > 0 && stallMs > cpuLimitMs + 45) {
        slot.terminating = true;
        this.onViolation(slot, {
          reason: 'cpu_limit',
          code: ERROR_CODES.CPU_LIMIT,
          message:
            `${ERROR_CODES.CPU_LIMIT}: Isolate ${slot.id} stalled in synchronous CPU execution ` +
            `for ${stallMs}ms (limit ${cpuLimitMs}ms). Isolate preemptively terminated and replaced.`,
        });
        continue;
      }

      // 3. Detect file-level wall timeout
      if (wallTimeoutMs > 0 && wallMs > wallTimeoutMs) {
        if (!ctl.isCancelRequested()) {
          ctl.requestCancel();
          slot.cancelRequestedAt = now;
        } else if (now - (slot.cancelRequestedAt || now) > 150) {
          slot.terminating = true;
          this.onViolation(slot, {
            reason: 'wall_timeout',
            code: ERROR_CODES.WALL_TIMEOUT,
            message:
              `${ERROR_CODES.WALL_TIMEOUT}: Isolate ${slot.id} exceeded file wall timeout ` +
              `(${wallMs}ms > ${wallTimeoutMs}ms). Isolate terminated and replaced.`,
          });
        }
      }
    }
  }
}
