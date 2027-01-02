/**
 * Cloudflare workerd-inspired IoContext.
 *
 * Tracks every asynchronous resource opened within a single test execution
 * context (timers, intervals, immediates, AbortControllers, waitUntil tasks).
 * On teardown, all lingering resources are cleanly aborted and cleared so
 * forgotten timers never hang the test runner or leak into subsequent tests.
 */
export class IoContext {
  constructor({ clock = null, onActivity = null, jitterMs = 0, jitterSeed = 1 } = {}) {
    this.clock = clock;
    this.onActivity = onActivity;
    this.jitterMs = Math.max(0, Number(jitterMs) || 0);
    this._jitterState = ((Number(jitterSeed) || 1) * 2654435761) >>> 0;
    this.disposed = false;

    this.timeouts = new Set();
    this.intervals = new Set();
    this.immediates = new Set();
    this.abortControllers = new Set();
    this.waitUntilPromises = new Set();
    this.waitUntilErrors = [];

    this.stats = {
      timersCreated: 0,
      intervalsCreated: 0,
      immediatesCreated: 0,
      waitUntilCount: 0,
    };

    // Standard Jest/Vitest/Testing-Library fake timer detection signal (`setTimeout._isMockFunction === true`)
    Object.defineProperty(this.setTimeout, '_isMockFunction', {
      get: () => Boolean(this.clock && this.clock.isFake()),
      enumerable: true,
      configurable: true,
    });
  }

  #nextJitterMs() {
    if (this.jitterMs <= 0) return 0;
    this._jitterState = (this._jitterState + 0x6d2b79f5) | 0;
    let t = Math.imul(this._jitterState ^ (this._jitterState >>> 15), 1 | this._jitterState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const rand = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.round(rand * this.jitterMs);
  }

  setTimeout = (fn, delay = 0, ...args) => {
    if (this.disposed) return { _disposed: true, ref() { return this; }, unref() { return this; } };
    this.stats.timersCreated += 1;

    if (this.clock && this.clock.isFake()) {
      return this.clock.scheduleTimeout(fn, delay, args);
    }

    const effectiveDelay = Math.max(0, (Number(delay) || 0) + this.#nextJitterMs());
    const handle = globalThis.setTimeout(() => {
      this.timeouts.delete(handle);
      if (this.disposed) return;
      if (this.clock) this.clock.advanceFrozenNow();
      if (this.onActivity) this.onActivity();
      if (typeof fn === 'function') {
        fn(...args);
      }
    }, effectiveDelay);

    this.timeouts.add(handle);
    return handle;
  };

  clearTimeout = (handle) => {
    if (this.clock && this.clock.isFake()) {
      this.clock.clearTimer(handle);
      return;
    }
    this.timeouts.delete(handle);
    globalThis.clearTimeout(handle);
  };

  setInterval = (fn, delay = 0, ...args) => {
    if (this.disposed) return { _disposed: true, ref() { return this; }, unref() { return this; } };
    this.stats.intervalsCreated += 1;

    if (this.clock && this.clock.isFake()) {
      return this.clock.scheduleInterval(fn, delay, args);
    }

    const handle = globalThis.setInterval(() => {
      if (this.disposed) {
        globalThis.clearInterval(handle);
        this.intervals.delete(handle);
        return;
      }
      if (this.clock) this.clock.advanceFrozenNow();
      if (this.onActivity) this.onActivity();
      if (typeof fn === 'function') {
        fn(...args);
      }
    }, delay);

    this.intervals.add(handle);
    return handle;
  };

  clearInterval = (handle) => {
    if (this.clock && this.clock.isFake()) {
      this.clock.clearTimer(handle);
      return;
    }
    this.intervals.delete(handle);
    globalThis.clearInterval(handle);
  };

  setImmediate = (fn, ...args) => {
    if (this.disposed) return { _disposed: true };
    this.stats.immediatesCreated += 1;

    const handle = globalThis.setImmediate(() => {
      this.immediates.delete(handle);
      if (this.disposed) return;
      if (this.clock) this.clock.advanceFrozenNow();
      if (this.onActivity) this.onActivity();
      if (typeof fn === 'function') {
        fn(...args);
      }
    });

    this.immediates.add(handle);
    return handle;
  };

  clearImmediate = (handle) => {
    this.immediates.delete(handle);
    globalThis.clearImmediate(handle);
  };

  createAbortController() {
    const ac = new AbortController();
    if (this.disposed) {
      ac.abort(new Error('IoContext already disposed'));
    } else {
      this.abortControllers.add(ac);
    }
    return ac;
  }

  /**
   * Cloudflare Workers ExecutionContext.waitUntil(promise).
   * Registers background async work that the runtime awaits before finalizing
   * the test context.
   */
  waitUntil = (promise) => {
    if (this.disposed) return;
    this.stats.waitUntilCount += 1;
    const tracked = Promise.resolve(promise)
      .catch((err) => {
        this.waitUntilErrors.push(err);
      })
      .finally(() => {
        this.waitUntilPromises.delete(tracked);
      });
    this.waitUntilPromises.add(tracked);
  };

  /**
   * Cloudflare Workers ExecutionContext.passThroughOnException() stub.
   */
  passThroughOnException = () => {};

  async drainWaitUntil(timeoutMs = 2000) {
    if (this.waitUntilPromises.size === 0) return { errors: this.waitUntilErrors.slice() };

    const drainAll = async () => {
      while (this.waitUntilPromises.size > 0) {
        await Promise.allSettled(Array.from(this.waitUntilPromises));
      }
    };

    let timer = null;
    try {
      await Promise.race([
        drainAll(),
        new Promise((_, reject) => {
          timer = globalThis.setTimeout(
            () => reject(new Error(`ctx.waitUntil() did not settle within ${timeoutMs}ms`)),
            timeoutMs
          );
        }),
      ]);
    } finally {
      if (timer) globalThis.clearTimeout(timer);
    }
    return { errors: this.waitUntilErrors.slice() };
  }

  /**
   * Snapshot active leak counts before tearing down timers between tests.
   */
  drainLeakedHandles() {
    const leaked = {
      timeouts: this.timeouts.size + (this.clock?.isFake() ? this.clock.pendingTimeoutCount() : 0),
      intervals: this.intervals.size + (this.clock?.isFake() ? this.clock.pendingIntervalCount() : 0),
      immediates: this.immediates.size,
    };

    for (const h of this.timeouts) globalThis.clearTimeout(h);
    this.timeouts.clear();
    for (const h of this.intervals) globalThis.clearInterval(h);
    this.intervals.clear();
    for (const h of this.immediates) globalThis.clearImmediate(h);
    this.immediates.clear();
    for (const ac of this.abortControllers) {
      if (!ac.signal.aborted) {
        try {
          ac.abort(new Error('Edge IoContext teardown'));
        } catch {
          // ignore
        }
      }
    }
    this.abortControllers.clear();

    if (this.clock && this.clock.isFake()) {
      this.clock.clearAllTimers();
    }

    return leaked;
  }

  dispose() {
    this.disposed = true;
    return this.drainLeakedHandles();
  }

  getExecutionContext() {
    return {
      waitUntil: this.waitUntil,
      passThroughOnException: this.passThroughOnException,
    };
  }
}
