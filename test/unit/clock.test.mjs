import { describe, test, expect } from 'edge:test';
import { setTimeout as sleepPromise } from 'node:timers/promises';

describe('EdgeClock (Fake Timers & Deterministic Virtual Time)', () => {
  test('drives setTimeout, setInterval, and Date.now() deterministically', (t) => {
    const fixed = Date.UTC(2026, 0, 1, 0, 0, 0);
    t.clock.install(fixed);

    const log = [];
    setTimeout(() => log.push(`t1:${Date.now() - fixed}`), 100);
    const iv = setInterval(() => log.push(`iv:${Date.now() - fixed}`), 50);

    expect(Date.now()).toBe(fixed);
    t.clock.tick(125);

    expect(Date.now()).toBe(fixed + 125);
    expect(log).toEqual(['iv:50', 't1:100', 'iv:100']);

    clearInterval(iv);
    t.clock.tick(200);
    expect(log).toHaveLength(3);
  });

  test('drives async node:timers/promises with tickAsync', async (t) => {
    t.clock.install(10000);
    let done = false;

    const p = sleepPromise(500, 'edge-ready').then((val) => {
      done = true;
      return val;
    });

    await t.clock.tickAsync(400);
    expect(done).toBe(false);

    await t.clock.tickAsync(100);
    expect(done).toBe(true);
    expect(await p).toBe('edge-ready');
    expect(Date.now()).toBe(10500);
  });
});
