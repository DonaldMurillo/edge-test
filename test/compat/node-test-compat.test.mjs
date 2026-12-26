import test, { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

describe('node:test API Compatibility', () => {
  const lifecycle = [];

  before(() => lifecycle.push('before'));
  after(() => lifecycle.push('after'));
  beforeEach(() => lifecycle.push('beforeEach'));
  afterEach(() => lifecycle.push('afterEach'));

  it('supports node:assert/strict and lifecycle hooks', () => {
    assert.deepEqual(lifecycle, ['before', 'beforeEach']);
    assert.strictEqual(2 + 2, 4);
  });

  test('supports nested subtests (t.test) and t.mock.fn', async (t) => {
    const spy = t.mock.fn((a, b) => a + b);
    await t.test('subtest A', () => {
      assert.strictEqual(spy(3, 4), 7);
    });
    await t.test('subtest B', () => {
      assert.strictEqual(spy.mock.callCount(), 1);
      t.diagnostic('nested subtests verified inside V8 isolate');
    });
  });

  test.skip('explicitly skipped test', () => {
    throw new Error('should never run');
  });

  test.todo('future planned test');
});
