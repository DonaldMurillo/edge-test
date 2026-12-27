import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runTests } from '../../src/index.mjs';

async function runWithSetup(t, setup, source) {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'edge-setup-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  writeFileSync(path.join(rootDir, 'setup.mjs'), setup);
  writeFileSync(path.join(rootDir, 'example.test.mjs'), source);
  return runTests(['example.test.mjs'], {
    rootDir, isolates: 1, diskCache: false, setupFiles: ['setup.mjs'],
  });
}

it('propagates a failing setup hook through nested suites', async (t) => {
  const result = await runWithSetup(t, `
    import { beforeAll } from 'vitest';
    beforeAll(() => { throw new Error('setup failed'); });
  `, `
    import { describe, beforeAll, it } from 'vitest';
    describe('parent', () => {
      beforeAll(() => { throw new Error('child hook should not run'); });
      describe('child', () => it('must not pass', () => {}));
    });
  `);
  assert.equal(result.ok, false);
  assert.equal(result.summary.failedTests, 1);
  assert.equal(result.files[0].tests[0].error.message, 'setup failed');
});

it('exposes the test file path to Vitest setup hooks', async (t) => {
  const result = await runWithSetup(t, `
    import { beforeAll, expect } from 'vitest';
    beforeAll(() => { globalThis.seen = expect.getState().testPath; });
  `, `
    import { it, expect } from 'vitest';
    it('runs setup in the context of the test file', () => {
      expect(globalThis.seen).toBe(expect.getState().testPath);
      expect(globalThis.seen.endsWith('example.test.mjs')).toBe(true);
    });
  `);
  assert.equal(result.summary.passedTests, 1);
  assert.equal(result.ok, true);
});

it('preserves a falsy rejection from a setup hook', async (t) => {
  const result = await runWithSetup(t, `
    import { beforeAll } from 'vitest';
    beforeAll(() => Promise.reject(undefined));
  `, `
    import { it } from 'vitest';
    it('never runs', () => {});
  `);
  assert.equal(result.summary.failedTests, 1);
});

it('spreads only homogeneous tables for it.each and describe.each', async (t) => {
  const result = await runWithSetup(t, '', `
    import { describe, it, expect } from 'vitest';
    const mixed = [null, ['starter', 'growth']];
    it.each(mixed)('mixed %j', (value) => {
      if (value !== null) expect(value).toEqual(mixed[1]);
    });
    describe.each(mixed)('suite %j', (value) => {
      it('receives one value', () => {
        if (value !== null) expect(value).toEqual(mixed[1]);
      });
    });
    it.each([[2, 3]])('tuple %d %d', (a, b) => expect(a + b).toBe(5));
  `);
  assert.equal(result.summary.passedTests, 5);
});

it('supports read-only fs/promises handles on the overlay, with no native descriptor', async (t) => {
  const result = await runWithSetup(t, '', `
    import { it, expect } from 'vitest';
    import { open, writeFile, readFile } from 'node:fs/promises';
    it('reads through the virtual filesystem', async () => {
      await writeFile('example.txt', 'virtual');
      const handle = await open('example.txt', 'r');
      expect((await handle.stat()).size).toBe(7);
      expect(await handle.readFile('utf8')).toBe('virtual');
      expect(await handle.readFile('utf8')).toBe('');
      await handle.close();
      await expect(handle.readFile()).rejects.toThrow(/closed/);
      await expect(open('example.txt', 'w')).rejects.toThrow(/read-only/);
      expect(await readFile('example.txt', 'utf8')).toBe('virtual');
    });
  `);
  assert.equal(result.files[0].fileError, null);
  assert.equal(result.summary.passedTests, 1, result.files[0].tests[0]?.error?.message);
});

it('exposes the virtual WriteStream class for constructors and instance checks', async (t) => {
  const result = await runWithSetup(t, '', `
    import { it, expect } from 'vitest';
    import { WriteStream, createWriteStream, readFileSync } from 'node:fs';
    import { finished } from 'node:stream/promises';
    it('writes through the overlay', async () => {
      const direct = new WriteStream('answer');
      direct.end('42');
      await finished(direct);
      expect(readFileSync('answer', 'utf8')).toBe('42');
      const stream = createWriteStream('other');
      expect(stream instanceof WriteStream).toBe(true);
      stream.end('hello');
      await finished(stream);
      expect(readFileSync('other', 'utf8')).toBe('hello');
    });
  `);
  assert.equal(result.files[0].fileError, null);
  assert.equal(result.summary.passedTests, 1);
});
