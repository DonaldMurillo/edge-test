import { describe, test, expect } from 'edge:test';

describe('Cross-Realm expect() & MockRegistry', () => {
  test('deepEqual handles objects, arrays, Map, Set, Date, RegExp, TypedArray across realms', () => {
    expect({ a: [1, 2], nested: { ok: true } }).toEqual({ a: [1, 2], nested: { ok: true } });
    expect(new Map([['x', 1]])).toEqual(new Map([['x', 1]]));
    expect(new Set([1, 2, 3])).toEqual(new Set([3, 2, 1]));
    expect(new Date(12345)).toEqual(new Date(12345));
    expect(/edge-\d+/gi).toEqual(/edge-\d+/gi);
    expect(new Uint8Array([1, 2, 3])).toEqual(new Uint8Array([1, 2, 3]));
    expect({ a: 1, b: 2, c: 3 }).toMatchObject({ a: 1, c: 3 });
    expect({ nested: { key: 'val' } }).toHaveProperty('nested.key', 'val');
    expect(0.1 + 0.2).toBeCloseTo(0.3, 5);
  });

  test('async resolves and rejects matchers', async () => {
    await expect(Promise.resolve({ ok: true })).resolves.toEqual({ ok: true });
    await expect(Promise.reject(new Error('boom-42'))).rejects.toThrow(/boom-42/);
  });

  test('mock.fn and spyOn track calls, once overrides, and restore cleanly', (t) => {
    const fn = t.mock.fn((x) => x * 2);
    fn.mockReturnValueOnce(99);
    expect(fn(5)).toBe(99);
    expect(fn(5)).toBe(10);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenCalledWith(5);
    expect(fn).toHaveReturnedWith(10);

    const svc = { compute: (n) => n + 1 };
    const spy = t.mock.spyOn(svc, 'compute', (n) => n + 100);
    expect(svc.compute(4)).toBe(104);
    expect(spy).toHaveBeenLastCalledWith(4);
    spy.mockRestore();
    expect(svc.compute(4)).toBe(5);
  });
});
