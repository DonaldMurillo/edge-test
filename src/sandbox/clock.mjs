const RealDate = Date;
const realPerformanceNow = () => performance.now();

/**
 * Deterministic Virtual Clock + Cloudflare Workers Frozen Clock.
 *
 * Modes:
 *   1. Real mode (default): Date.now() delegates to system clock.
 *   2. Frozen mode (`frozenClock: true`): Mirrors Cloudflare Workers' Spectre
 *      mitigation where `Date.now()` remains frozen during synchronous CPU turns
 *      and only advances across I/O boundaries (`advanceFrozenNow()`).
 *   3. Fake timer mode (`clock.install()`): Deterministic virtual time with
 *      `tick(ms)`, `tickAsync(ms)`, `runAll()`, `setSystemTime(ts)`.
 */
export class EdgeClock {
  constructor({ frozenClock = false, initialTime = null } = {}) {
    this.frozenMode = Boolean(frozenClock);
    this.fakeMode = false;

    this._frozenNow = initialTime ?? RealDate.now();
    this._fakeNow = initialTime ?? RealDate.now();
    this._perfOrigin = realPerformanceNow();
    this._fakePerfNow = 0;

    this._nextId = 1;
    /** @type {Map<number, { id: number, fn: Function, args: any[], fireAt: number, interval: number | null, order: number }>} */
    this._timers = new Map();
    this._seq = 0;
  }

  isFake() {
    return this.fakeMode;
  }

  now() {
    if (this.fakeMode) return this._fakeNow;
    if (this.frozenMode) return this._frozenNow;
    return RealDate.now();
  }

  perfNow() {
    if (this.fakeMode) return this._fakePerfNow;
    if (this.frozenMode) return this._frozenNow - this._perfOrigin;
    return realPerformanceNow();
  }

  /**
   * Called by IoContext / I/O shims whenever a real I/O or timer event arrives,
   * advancing the Cloudflare-style frozen clock.
   */
  advanceFrozenNow() {
    if (this.frozenMode && !this.fakeMode) {
      this._frozenNow = RealDate.now();
    }
  }

  install(startTime = null) {
    this.fakeMode = true;
    let base = RealDate.now();
    if (startTime !== null && startTime !== undefined) {
      if (startTime instanceof RealDate || Object.prototype.toString.call(startTime) === '[object Date]') {
        base = startTime.getTime();
      } else if (typeof startTime === 'object') {
        if (startTime.now !== undefined && startTime.now !== null) {
          base =
            startTime.now instanceof RealDate || Object.prototype.toString.call(startTime.now) === '[object Date]'
              ? startTime.now.getTime()
              : Number(startTime.now);
        }
      } else {
        const parsed = Number(startTime);
        if (!Number.isNaN(parsed)) base = parsed;
      }
    }
    this._fakeNow = base;
    this._fakePerfNow = 0;
    this._timers.clear();
    return this;
  }

  uninstall() {
    this.fakeMode = false;
    this._timers.clear();
    this._frozenNow = RealDate.now();
    return this;
  }

  setSystemTime(time) {
    const ms = time instanceof RealDate ? time.getTime() : Number(time);
    if (this.fakeMode) {
      this._fakeNow = ms;
    } else if (this.frozenMode) {
      this._frozenNow = ms;
    } else {
      this.install(ms);
    }
  }

  scheduleTimeout(fn, delay = 0, args = []) {
    const id = this._nextId++;
    const safeDelay = Math.max(0, Number(delay) || 0);
    this._timers.set(id, {
      id,
      fn,
      args,
      fireAt: this._fakeNow + safeDelay,
      interval: null,
      order: this._seq++,
    });
    return { _edgeTimerId: id, ref() { return this; }, unref() { return this; } };
  }

  scheduleInterval(fn, delay = 0, args = []) {
    const id = this._nextId++;
    const safeDelay = Math.max(1, Number(delay) || 1);
    this._timers.set(id, {
      id,
      fn,
      args,
      fireAt: this._fakeNow + safeDelay,
      interval: safeDelay,
      order: this._seq++,
    });
    return { _edgeTimerId: id, ref() { return this; }, unref() { return this; } };
  }

  clearTimer(handle) {
    if (!handle) return;
    const id = typeof handle === 'number' ? handle : handle._edgeTimerId;
    if (id !== undefined) this._timers.delete(id);
  }

  clearAllTimers() {
    this._timers.clear();
  }

  pendingTimeoutCount() {
    let n = 0;
    for (const t of this._timers.values()) if (t.interval === null) n += 1;
    return n;
  }

  pendingIntervalCount() {
    let n = 0;
    for (const t of this._timers.values()) if (t.interval !== null) n += 1;
    return n;
  }

  #nextTimerBefore(targetMs) {
    let best = null;
    for (const t of this._timers.values()) {
      if (t.fireAt <= targetMs) {
        if (!best || t.fireAt < best.fireAt || (t.fireAt === best.fireAt && t.order < best.order)) {
          best = t;
        }
      }
    }
    return best;
  }

  tick(ms) {
    if (!this.fakeMode) {
      throw new Error('EdgeClock.tick() requires fake timers. Call clock.install() first.');
    }
    const delta = Math.max(0, Number(ms) || 0);
    const target = this._fakeNow + delta;

    let guard = 0;
    while (true) {
      const next = this.#nextTimerBefore(target);
      if (!next) break;
      if (++guard > 100000) {
        throw new Error('EdgeClock.tick() exceeded 100,000 timer invocations (possible infinite interval loop).');
      }
      const step = next.fireAt - this._fakeNow;
      this._fakeNow = next.fireAt;
      this._fakePerfNow += step;

      if (next.interval !== null) {
        next.fireAt = this._fakeNow + next.interval;
        next.order = this._seq++;
      } else {
        this._timers.delete(next.id);
      }

      if (typeof next.fn === 'function') {
        next.fn(...next.args);
      }
    }

    const rem = target - this._fakeNow;
    this._fakeNow = target;
    this._fakePerfNow += rem;
  }

  async tickAsync(ms) {
    if (!this.fakeMode) {
      throw new Error('EdgeClock.tickAsync() requires fake timers. Call clock.install() first.');
    }
    const delta = Math.max(0, Number(ms) || 0);
    const target = this._fakeNow + delta;

    let guard = 0;
    while (true) {
      await flushMicrotasks();
      const next = this.#nextTimerBefore(target);
      if (!next) break;
      if (++guard > 100000) {
        throw new Error('EdgeClock.tickAsync() exceeded 100,000 timer invocations.');
      }
      const step = next.fireAt - this._fakeNow;
      this._fakeNow = next.fireAt;
      this._fakePerfNow += step;

      if (next.interval !== null) {
        next.fireAt = this._fakeNow + next.interval;
        next.order = this._seq++;
      } else {
        this._timers.delete(next.id);
      }

      if (typeof next.fn === 'function') {
        next.fn(...next.args);
      }
      await flushMicrotasks();
    }

    const rem = target - this._fakeNow;
    this._fakeNow = target;
    this._fakePerfNow += rem;
    await flushMicrotasks();
  }

  getTimerCount() {
    return this._timers.size;
  }

  runAll(maxTimers = 10000) {
    if (!this.fakeMode) {
      throw new Error('EdgeClock.runAll() requires fake timers. Call clock.install() first.');
    }
    let count = 0;
    while (this._timers.size > 0) {
      const next = this.#nextTimerBefore(Number.POSITIVE_INFINITY);
      if (!next) break;
      if (++count > maxTimers) {
        throw new Error(`EdgeClock.runAll() exceeded ${maxTimers} timer invocations.`);
      }
      const step = Math.max(0, next.fireAt - this._fakeNow);
      this._fakeNow = next.fireAt;
      this._fakePerfNow += step;
      if (next.interval !== null) {
        next.fireAt = this._fakeNow + next.interval;
        next.order = this._seq++;
      } else {
        this._timers.delete(next.id);
      }
      if (typeof next.fn === 'function') {
        next.fn(...next.args);
      }
    }
  }

  runOnlyPendingTimers() {
    if (!this.fakeMode) {
      throw new Error('EdgeClock.runOnlyPendingTimers() requires fake timers. Call clock.install() first.');
    }
    const pendingIds = new Set(this._timers.keys());
    let guard = 0;
    while (pendingIds.size > 0) {
      let best = null;
      for (const id of pendingIds) {
        const t = this._timers.get(id);
        if (!t) {
          pendingIds.delete(id);
          continue;
        }
        if (!best || t.fireAt < best.fireAt || (t.fireAt === best.fireAt && t.order < best.order)) {
          best = t;
        }
      }
      if (!best) break;
      pendingIds.delete(best.id);
      if (++guard > 100000) break;
      const step = Math.max(0, best.fireAt - this._fakeNow);
      this._fakeNow = best.fireAt;
      this._fakePerfNow += step;
      if (best.interval !== null) {
        best.fireAt = this._fakeNow + best.interval;
        best.order = this._seq++;
      } else {
        this._timers.delete(best.id);
      }
      if (typeof best.fn === 'function') {
        best.fn(...best.args);
      }
    }
  }

  advanceTimersToNextTimer(steps = 1) {
    if (!this.fakeMode) {
      throw new Error('EdgeClock.advanceTimersToNextTimer() requires fake timers. Call clock.install() first.');
    }
    const count = Math.max(1, Number(steps) || 1);
    for (let i = 0; i < count; i += 1) {
      const next = this.#nextTimerBefore(Number.POSITIVE_INFINITY);
      if (!next) break;
      const step = Math.max(0, next.fireAt - this._fakeNow);
      this._fakeNow = next.fireAt;
      this._fakePerfNow += step;
      if (next.interval !== null) {
        next.fireAt = this._fakeNow + next.interval;
        next.order = this._seq++;
      } else {
        this._timers.delete(next.id);
      }
      if (typeof next.fn === 'function') {
        next.fn(...next.args);
      }
    }
  }

  async runAllAsync(maxTimers = 10000) {
    if (!this.fakeMode) {
      throw new Error('EdgeClock.runAllAsync() requires fake timers. Call clock.install() first.');
    }
    let count = 0;
    while (this._timers.size > 0) {
      await flushMicrotasks();
      const next = this.#nextTimerBefore(Number.POSITIVE_INFINITY);
      if (!next) break;
      if (++count > maxTimers) {
        throw new Error(`EdgeClock.runAllAsync() exceeded ${maxTimers} timer invocations.`);
      }
      const step = Math.max(0, next.fireAt - this._fakeNow);
      this._fakeNow = next.fireAt;
      this._fakePerfNow += step;
      if (next.interval !== null) {
        next.fireAt = this._fakeNow + next.interval;
        next.order = this._seq++;
      } else {
        this._timers.delete(next.id);
      }
      if (typeof next.fn === 'function') {
        next.fn(...next.args);
      }
      await flushMicrotasks();
    }
  }

  /**
   * Create a Date constructor bound to this EdgeClock for injection into a v8::Context.
   */
  createDateConstructor() {
    const clock = this;
    function EdgeDate(...args) {
      if (!new.target) {
        return new RealDate(clock.now()).toString();
      }
      const ctorArgs = args.length === 0 ? [clock.now()] : args;
      if (new.target === EdgeDate) {
        return new RealDate(...ctorArgs);
      }
      return Reflect.construct(RealDate, ctorArgs, new.target);
    }
    Object.defineProperty(EdgeDate, 'name', { value: 'Date', configurable: true });
    EdgeDate.prototype = RealDate.prototype;
    EdgeDate.now = () => clock.now();
    EdgeDate.parse = RealDate.parse;
    EdgeDate.UTC = RealDate.UTC;
    Object.setPrototypeOf(EdgeDate, RealDate);
    return EdgeDate;
  }
}

function flushMicrotasks() {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
}
