// @edge-isolation isolate
import { describe, test, expect } from 'edge:test';

describe('Trust Cordon Dedicated V8 Isolate (@edge-isolation isolate)', () => {
  test('runs inside a dedicated single-use V8 Isolate cordon', () => {
    const arr = Array.from({ length: 1000 }, (_, i) => i * 2);
    expect(arr[500]).toBe(1000);
    expect(arr).toHaveLength(1000);
  });
});
