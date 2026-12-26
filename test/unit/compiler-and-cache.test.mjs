import { describe, test, expect } from 'edge:test';
import { transformSource, detectModuleFormat } from '../../src/compiler/transformer.mjs';
import { BytecodeCache } from '../../src/compiler/bytecode-cache.mjs';

describe('Compiler Transformer & V8 Bytecode Cache', () => {
  test('strips TypeScript types and transforms enums natively', () => {
    const ts = `
      enum Mode { Fast = 1, Safe = 2 }
      interface Opts { mode: Mode; name: string }
      export function greet(opts: Opts): string { return opts.name + ':' + opts.mode; }
    `;
    const out = transformSource('/virtual/demo.ts', ts);
    expect(out.transformed).toBe(true);
    expect(out.format).toBe('esm');
    expect(out.code).not.toContain('interface Opts');
    expect(out.code).toContain('export function greet');
    expect(out.contentHash).toHaveLength(24);
  });

  test('detects ESM, CJS, and JSON module formats accurately', () => {
    expect(detectModuleFormat('/a/b.mjs', '')).toBe('esm');
    expect(detectModuleFormat('/a/b.cjs', '')).toBe('cjs');
    expect(detectModuleFormat('/a/b.json', '{}')).toBe('json');
    expect(detectModuleFormat('/a/b.mts', '')).toBe('esm');
    expect(detectModuleFormat('/a/b.cts', '')).toBe('cjs');
  });

  test('BytecodeCache enforces LRU eviction and tracks hit rates', () => {
    const cache = new BytecodeCache({ enabled: true, diskEnabled: false, maxEntries: 2 });
    expect(cache.get('esm', 'h1')).toBeNull();
    cache.set('esm', 'h1', Buffer.from([1, 2, 3, 4]));
    cache.set('esm', 'h2', Buffer.from([5, 6, 7, 8]));
    expect(cache.get('esm', 'h1')).toEqual(Buffer.from([1, 2, 3, 4]));

    // Adding h3 should evict h2 (least recently used) while keeping h1
    cache.set('esm', 'h3', Buffer.from([9, 10]));
    expect(cache.get('esm', 'h1')).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(cache.get('esm', 'h2')).toBeNull();

    const stats = cache.getStats();
    expect(stats.l1Hits).toBe(2);
    expect(stats.misses).toBe(2);
    expect(stats.hitRate).toBe(0.5);
  });
});
