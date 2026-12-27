import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverProjectConfig,
  loadConfig,
  discoverTestFiles,
  partitionTestFiles,
  decodeSourceMapLineTable,
  formatLcovReport,
} from '../../src/index.mjs';

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `edge-test-${prefix}-`));
}

describe('Zero-Config Auto-Discovery, Bundler-Wall Routing, & SourceMap LCOV Coverage', () => {
  test('auto-discovers vitest.config.mts + tsconfig.json paths, setupFiles, dir, and virtual prefixes', async () => {
    const dir = makeTmp('autoconfig-vitest');
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const x = 1;\n');
      fs.writeFileSync(path.join(dir, 'src/utils.ts'), 'export const u = 2;\n');
      fs.writeFileSync(path.join(dir, 'tests/setup.ts'), '// setup\n');
      fs.writeFileSync(
        path.join(dir, 'tsconfig.json'),
        `{
          // JSONC comment
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@/*": ["./src/*"],
            }
          }
        }`
      );
      fs.writeFileSync(
        path.join(dir, 'vitest.config.mts'),
        `import { resolve } from 'path';
        export default {
          plugins: [{
            resolveId(source) { if (source.startsWith('compiler:')) return source; }
          }],
          resolve: {
            alias: [
              { find: /^mylib$/, replacement: resolve('./src/index.ts') },
              { find: /^mylib(.*)$/, replacement: resolve('./src/$1.ts') },
            ]
          },
          test: {
            globals: true,
            environment: 'node',
            dir: 'tests',
            setupFiles: ['tests/setup.ts'],
          }
        };`
      );

      const detected = discoverProjectConfig(dir);
      assert.equal(detected.environment, 'node');
      assert.equal(detected.globals, true);
      assert.deepEqual(detected.targets, ['tests']);
      assert.deepEqual(detected.setupFiles, ['tests/setup.ts']);
      assert.deepEqual(detected.customVirtualPrefixes, ['compiler:']);
      assert.equal(detected.alias.mylib, path.join(dir, 'src/index.ts'));
      assert.equal(detected.alias['mylib/utils'], path.join(dir, 'src/utils.ts'));
      assert.equal(detected.alias['@'], path.join(dir, 'src/index.ts'));

      const cfg = await loadConfig({ rootDir: dir, hybrid: true });
      assert.deepEqual(cfg.autoTargets, ['tests']);
      assert.deepEqual(cfg.setupFiles, ['tests/setup.ts']);
      assert.equal(cfg.alias.mylib, path.join(dir, 'src/index.ts'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('auto-discovers jest.config.js setupFilesAfterEnv, testPathIgnorePatterns, and moduleNameMapper', () => {
    const dir = makeTmp('autoconfig-jest');
    try {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test/setup.ts'), '// jest setup\n');
      fs.writeFileSync(path.join(dir, 'src/index.ts'), 'export const a = 1;\n');
      fs.writeFileSync(
        path.join(dir, 'jest.config.js'),
        `module.exports = {
          testEnvironment: 'node',
          setupFilesAfterEnv: ['<rootDir>/test/setup.ts'],
          testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/e2e'],
          moduleNameMapper: {
            '^my-pkg$': '<rootDir>/src/index.ts',
          },
        };`
      );

      const detected = discoverProjectConfig(dir);
      assert.equal(detected.heavyRunner, 'jest');
      assert.deepEqual(detected.setupFiles, ['test/setup.ts']);
      assert.ok(detected.exclude.includes('**/test/e2e/**'));
      assert.equal(detected.alias['my-pkg'], path.join(dir, 'src/index.ts'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('routes Babel macros, custom Vite virtual prefixes, raw JSX in .js, and hoisted factory mocks to heavy lane', async () => {
    const dir = makeTmp('bundler-walls');
    try {
      fs.writeFileSync(path.join(dir, 'pure.test.ts'), `import { expect, test } from 'vitest'; test('a', () => expect(1).toBe(1));\n`);
      fs.writeFileSync(path.join(dir, 'macro.test.ts'), `import { isRN } from '../is.macro'; test('m', () => {});\n`);
      fs.writeFileSync(path.join(dir, 'virt.test.ts'), `import mod from 'compiler:valtio/react'; test('v', () => {});\n`);
      fs.writeFileSync(path.join(dir, 'rawjsx.test.js'), `import React from 'react'; test('j', () => render(<App />));\n`);
      fs.writeFileSync(
        path.join(dir, 'hoist.test.ts'),
        `import foo from './foo';\njest.mock('./foo', () => () => 42);\ntest('h', () => {});\n`
      );

      const config = await loadConfig({
        rootDir: dir,
        hybrid: true,
        autoVirtualPrefixes: ['compiler:'],
      });
      const discovered = discoverTestFiles([dir], config);
      const { fast, heavy } = partitionTestFiles(discovered, config);

      assert.deepEqual(fast.map((f) => path.basename(f.filePath)), ['pure.test.ts']);
      const heavyMap = Object.fromEntries(heavy.map((f) => [path.basename(f.filePath), f.laneReason]));
      assert.equal(heavyMap['macro.test.ts'], 'bundler:babel-macro');
      assert.equal(heavyMap['virt.test.ts'], 'bundler:virtual-import');
      assert.equal(heavyMap['rawjsx.test.js'], 'ext:.js:raw-jsx');
      assert.equal(heavyMap['hoist.test.ts'], 'bundler:hoisted-factory-mock');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('decodes SourceMap v3 VLQ line mappings and formats valid LCOV output', () => {
    // Line 1 -> orig line 1 (AAAA); Line 2 -> orig line 5 (AAIA: +4); Line 3 -> orig line 7 (AAEA: +2)
    const table = decodeSourceMapLineTable({
      version: 3,
      sources: ['src/App.tsx'],
      mappings: 'AAAA;AAIA;AAEA',
    });
    assert.equal(table.get(1), 1);
    assert.equal(table.get(2), 5);
    assert.equal(table.get(3), 7);

    const mockFile = {
      file: 'src/App.tsx',
      lines: { total: 2, covered: 1, pct: 50 },
      functions: { total: 1, covered: 1, pct: 100 },
      branches: { total: 2, covered: 1, pct: 50 },
    };
    Object.defineProperty(mockFile, '_lineHits', { value: [[5, 3], [7, 0]], enumerable: false });
    const lcov = formatLcovReport({ files: [mockFile] });
    assert.ok(lcov.includes('SF:src/App.tsx'));
    assert.ok(lcov.includes('DA:5,3'));
    assert.ok(lcov.includes('DA:7,0'));
    assert.ok(lcov.includes('LF:2'));
    assert.ok(lcov.includes('LH:1'));
    assert.ok(lcov.includes('end_of_record'));
  });
});
