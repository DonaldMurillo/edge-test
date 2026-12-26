// @edge-isolation test
import { describe, test, expect } from 'edge:test';

// Top-level mutable file state — in `isolation: 'test'` mode, EVERY test runs
// inside its own brand-new v8::Context realm so even file-local variables reset!
let fileLocalCounter = 0;

describe('Per-Test Realm Isolation (@edge-isolation test)', () => {
  test('first test mutates file-local variable and globalThis', () => {
    fileLocalCounter += 42;
    globalThis.__PER_TEST_FLAG__ = true;
    expect(fileLocalCounter).toBe(42);
    expect(globalThis.__PER_TEST_FLAG__).toBe(true);
  });

  test('second test gets a brand-new v8::Context and sees fileLocalCounter === 0', () => {
    expect(fileLocalCounter).toBe(0);
    expect(globalThis.__PER_TEST_FLAG__).toBeUndefined();
  });
});
