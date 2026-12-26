import fs from 'node:fs';
import { describe, test, expect } from 'edge:test';
import { state, increment, addTag } from '../fixtures/shared-singleton.mjs';

describe('Isolation Poisoner (File A)', () => {
  test('aggressively mutates globals, prototypes, process.env, singletons, timers, and VFS', () => {
    // 1. Pollute globalThis & prototypes inside this realm
    globalThis.__EDGE_POISON_GLOBAL__ = 'infected-by-file-a';
    Array.prototype.__EDGE_HACK__ = () => 'pwned';
    Object.prototype.__EDGE_OBJ_LEAK__ = 999;

    // 2. Pollute process.env
    process.env.EDGE_SECRET_LEAK = 'super-secret-from-a';

    // 3. Mutate shared ES module singleton
    expect(state.counter).toBe(0);
    expect(increment(500)).toBe(500);
    expect(addTag('poison-a')).toEqual(['poison-a']);

    // 4. Write to Copy-on-Write VFS
    fs.writeFileSync('cow-poison-artifact.txt', 'must-not-touch-disk');
    expect(fs.readFileSync('cow-poison-artifact.txt', 'utf8')).toBe('must-not-touch-disk');

    // 5. Leave a rogue interval active (must be auto-cleaned by IoContext)
    setInterval(() => {}, 10);

    expect([1].__EDGE_HACK__()).toBe('pwned');
    expect(({}).__EDGE_OBJ_LEAK__).toBe(999);
  });
});
