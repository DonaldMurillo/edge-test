// @edge-frozen-clock true
import { describe, test, expect } from 'edge:test';

describe('Cloudflare ExecutionContext.waitUntil() & Frozen Clock', () => {
  test('awaits ctx.waitUntil() background promises before finishing test', async (t) => {
    let backgroundDone = false;

    t.ctx.waitUntil(
      new Promise((resolve) => {
        setTimeout(() => {
          backgroundDone = true;
          resolve();
        }, 25);
      })
    );

    // Function returns BEFORE waitUntil completes; harness must drain it!
    expect(backgroundDone).toBe(false);
    // Attach check in KV after waitUntil settles via nested waitUntil
    t.ctx.waitUntil(
      new Promise((resolve) => {
        setTimeout(async () => {
          await t.env.KV.put('bg:done', String(backgroundDone));
          resolve();
        }, 40);
      })
    );
  });

  test('freezes Date.now() during synchronous CPU execution and advances across I/O', async () => {
    const t0 = Date.now();
    // Synchronous busy spin for ~12ms: Cloudflare frozen clock MUST NOT advance!
    const hrStart = process.hrtime.bigint();
    while (Number(process.hrtime.bigint() - hrStart) < 12_000_000) {
      // spin
    }
    const t1 = Date.now();
    expect(t1).toBe(t0);

    // Yield across a real timer I/O event -> frozen clock advances!
    await new Promise((resolve) => setTimeout(resolve, 20));
    const t2 = Date.now();
    expect(t2).toBeGreaterThan(t0);
  });

  test('supports scoped mock.module() with dynamic import()', async (t) => {
    t.mock.module('virtual-payments-sdk', () => ({
      charge: (amount) => ({ charged: amount, currency: 'USD', mocked: true }),
    }));

    const sdk = await import('virtual-payments-sdk');
    expect(sdk.charge(2500)).toEqual({ charged: 2500, currency: 'USD', mocked: true });
  });
});
