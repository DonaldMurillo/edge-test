import fs from 'node:fs';
import { describe, test, expect } from 'edge:test';
import { state, increment } from '../fixtures/shared-singleton.mjs';

describe('Isolation Verifier (File B)', () => {
  test('observes completely clean V8 realm, prototypes, env, singleton, and VFS', () => {
    expect(globalThis.__EDGE_POISON_GLOBAL__).toBeUndefined();
    expect(Array.prototype.__EDGE_HACK__).toBeUndefined();
    expect(Object.prototype.__EDGE_OBJ_LEAK__).toBeUndefined();
    expect(process.env.EDGE_SECRET_LEAK).toBeUndefined();

    // Fresh isolated module graph -> singleton starts at 0 even if running in same V8 Isolate!
    expect(state.counter).toBe(0);
    expect(state.tags).toEqual([]);
    expect(increment(7)).toBe(7);

    // CoW write from File A never touched disk or leaked into File B
    expect(fs.existsSync('cow-poison-artifact.txt')).toBe(false);
  });
});
