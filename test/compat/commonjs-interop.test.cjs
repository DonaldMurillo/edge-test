const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { multiply, getCallCount } = require('../fixtures/cjs-helper.cjs');

describe('CommonJS Interop & V8 compileFunction Bytecode Cache', () => {
  it('loads CJS dependencies inside isolated realm with virtualized fs', () => {
    assert.equal(getCallCount(), 0);
    assert.equal(multiply(6, 7), 42);
    assert.equal(getCallCount(), 1);

    fs.writeFileSync('cjs-cow-temp.txt', 'hello-cjs');
    assert.equal(fs.readFileSync('cjs-cow-temp.txt', 'utf8'), 'hello-cjs');
  });
});
