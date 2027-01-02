import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import https from 'node:https';
import moduleApi from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { transformSource } from '../compiler/transformer.mjs';
import { resolveSpecifier } from './module-resolver.mjs';
import { ERROR_CODES } from '../protocol.mjs';

const hostRequire = moduleApi.createRequire(import.meta.url);

/**
 * Per-Context Isolated Module Loader supporting:
 *   - ESM (`vm.SourceTextModule` + V8 `cachedData` bytecode reuse)
 *   - CJS (`vm.compileFunction` + V8 `cachedData` bytecode reuse)
 *   - TypeScript (native Node 22 `stripTypeScriptTypes` transform cache)
 *   - JSON modules
 *   - Capability-virtualized Node builtins (`node:fs`, `node:process`, `node:timers`, `node:http/s`, `node:test`)
 *   - Virtual Edge modules (`edge:test`, `edge:env`, `edge:mock`, `edge:clock`, `edge:vfs`, `edge:fetch`)
 *   - Scoped `mock.module()` overrides without leaking across test contexts
 */
export class IsolatedModuleLoader {
  constructor({
    realm,
    bytecodeCache,
    sourceCache,
    vendorPool = null,
    mockRegistry = null,
    envKind = 'node',
    virtualExports = {},
    alias = null,
    overlay = null,
    transformOptions = null,
    onCacheProduced = null,
    onDependencyLoaded = null,
  }) {
    this.realm = realm;
    this.bytecodeCache = bytecodeCache;
    this.sourceCache = sourceCache; // Shared across contexts inside this isolate: Map<filePath, { mtimeMs, size, modeKey, compiled }>
    this.vendorPool = vendorPool;
    this.mockRegistry = mockRegistry;
    this.envKind = envKind || 'node';
    this.virtualExports = virtualExports;
    this.alias = alias;
    this.overlay = normalizeLoaderOverlay(overlay);
    this.transformOptions = transformOptions || {};
    this._modeKey = `${this.transformOptions.transpiler || 'native'}:${this.transformOptions.jsx || 'automatic'}:${this.transformOptions.jsxImportSource || ''}`;
    this.onCacheProduced = onCacheProduced;
    this.onDependencyLoaded = onDependencyLoaded;

    // Fresh per-context module instances (ZERO state bleed across test contexts!)
    /** @type {Map<string, vm.Module>} */
    this.esmCache = new Map();
    /** @type {Map<string, { id: string, filename: string, exports: any, loaded: boolean }>} */
    this.cjsCache = new Map();
    /** @type {Map<string, any>} */
    this.builtinCache = new Map();
    /** @type {Map<string, Function | object>} */
    this.moduleMocks = new Map();

    // Pre-build virtualized node:fs modules for this context
    this._nodeFs = realm.vfs.createNodeFsModules();

    this.stats = {
      modulesLoaded: 0,
      esmModules: 0,
      cjsModules: 0,
      compileTimeUs: 0,
    };
  }

  /**
   * Register a per-context module mock (cleared automatically when context ends).
   */
  registerMock(specifier, factoryOrExports, parentFilePath = null) {
    const def =
      factoryOrExports === undefined
        ? { __edgeAutoMock: true, specifier, parentFilePath }
        : factoryOrExports;
    this.moduleMocks.set(specifier, def);
    if (parentFilePath && (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/'))) {
      try {
        const resolved = resolveSpecifier(specifier, parentFilePath, 'esm', this.alias, this.overlay);
        if (resolved.kind === 'file') {
          this.moduleMocks.set(resolved.filePath, def);
          // Evict any previously cached instance in this context
          this.esmCache.delete(resolved.filePath);
          this.cjsCache.delete(resolved.filePath);
        }
      } catch {
        // Keep raw specifier mock for virtual/unresolvable modules
      }
    }
    this.esmCache.delete(`mock:${specifier}`);
    this.cjsCache.delete(specifier);
  }

  clearMocks() {
    this.moduleMocks.clear();
  }

  /**
   * Pre-register hoisted `jest.mock('./mod')` / `vi.mock('./mod', () => ...)` calls before ESM linking,
   * returning rewritten entry code (with hoisted mock statements blanked out to preserve line numbers).
   */
  #hoistModuleMocks(compiledCode, entryFilePath) {
    if (!this.mockRegistry || !/(?:jest|vi)\.mock\s*\(/.test(compiledCode)) {
      return compiledCode;
    }

    const masked = maskCommentsAndStrings(compiledCode);

    // 1. Factory-less auto-mocks: `vi.mock('./mod')` / `jest.mock('./mod')`
    const autoMockRe = /(?:^|[\n;])\s*(?:jest|vi)\.mock\(\s*(['"])[^'"]+\1\s*\)\s*;?/g;
    let m;
    while ((m = autoMockRe.exec(masked)) !== null) {
      const origSeg = compiledCode.slice(m.index, m.index + m[0].length);
      const specMatch = origSeg.match(/['"]([^'"]+)['"]/);
      const spec = specMatch?.[1];
      if (spec && !this.moduleMocks.has(spec)) {
        this.registerMock(spec, undefined, entryFilePath);
      }
    }

    // 2. Top-level self-contained factory mocks: `vi.mock('spec', () => ({ ... }))`
    // Skip files using `vi.hoisted(` because hoisted vars require full AST hoisting.
    if (/\bvi\.hoisted\s*\(/.test(masked)) {
      return compiledCode;
    }

    const factoryHeaderRe = /(?:^|[\n;])([ \t]*)(?:jest|vi)\.mock\s*\(\s*(['"])[^'"]+\2\s*,/g;
    let out = compiledCode;
    const replacements = [];
    let fm;
    while ((fm = factoryHeaderRe.exec(masked)) !== null) {
      const callStart = fm.index + (fm[0].startsWith('\n') || fm[0].startsWith(';') ? 1 : 0);
      const openParenIdx = compiledCode.indexOf('(', callStart);
      const factoryStart = fm.index + fm[0].length;
      const closeParenIdx = findMatchingParen(compiledCode, openParenIdx);
      if (closeParenIdx === -1) continue;

      const origHeader = compiledCode.slice(fm.index, factoryStart);
      const specMatch = origHeader.match(/(['"])([^'"]+)\1/);
      const spec = specMatch?.[2];
      if (!spec) continue;

      const factorySrc = compiledCode.slice(factoryStart, closeParenIdx).trim();
      if (!factorySrc) continue;

      let stmtEnd = closeParenIdx + 1;
      while (stmtEnd < compiledCode.length && (compiledCode[stmtEnd] === ' ' || compiledCode[stmtEnd] === '\t')) {
        stmtEnd += 1;
      }
      if (compiledCode[stmtEnd] === ';') stmtEnd += 1;

      const loader = this;
      const lazyFactory = async () => {
        const importOriginal = async () => loader.#loadActualExports(spec, entryFilePath);
        const fn = vm.runInContext(`(${factorySrc})`, loader.realm.context, {
          filename: `${entryFilePath}?hoisted-mock=${spec}`,
        });
        if (typeof fn === 'function') {
          return await fn(importOriginal);
        }
        return fn;
      };
      this.registerMock(spec, lazyFactory, entryFilePath);
      replacements.push({ start: callStart, end: stmtEnd });
    }

    // Blank out hoisted factory statements while keeping exact newline count
    for (let i = replacements.length - 1; i >= 0; i -= 1) {
      const { start, end } = replacements[i];
      const newlines = out.slice(start, end).replace(/[^\n]/g, '');
      out = out.slice(0, start) + newlines + out.slice(end);
    }

    return out;
  }

  /**
   * Load the real unmocked exports of `specifier` for `importOriginal()` inside hoisted mock factories.
   */
  async #loadActualExports(specifier, referencingFilePath) {
    const resolved = resolveSpecifier(specifier, referencingFilePath, 'esm', this.alias, this.overlay);
    if (resolved.kind === 'virtual') return this.virtualExports[resolved.specifier] || {};
    if (resolved.kind === 'builtin') return this.#loadBuiltin(resolved.specifier);
    const compiled = this.#getCompiledSource(resolved.filePath);
    if (compiled.format === 'cjs') {
      const val = this.#loadCjsModule(resolved.filePath);
      return val && typeof val === 'object' ? { default: val, ...val } : { default: val };
    }
    if (compiled.format === 'json') {
      const parsed = JSON.parse(compiled.code);
      return { default: parsed };
    }
    const mod = this.#createEsmModule(resolved.filePath);
    if (mod.status === 'unlinked') {
      await mod.link((childSpec, refMod) =>
        this.#resolveEsmDependency(childSpec, this.#refPathFromModule(refMod, resolved.filePath))
      );
    }
    if (mod.status === 'linked') await mod.evaluate();
    return { ...mod.namespace };
  }

  /**
   * Enable `vi.spyOn(ns, 'fn')` on `import * as ns from '...'` inside ESM test files
   * by wrapping the frozen native ESM namespace object in a live-binding configurable Proxy.
   */
  #wrapMutableEsmNamespaces(code) {
    const masked = maskCommentsAndStrings(code);
    if (!/\bspyOn\s*\(/.test(masked) || !/\bimport\s*\*\s*as\s+/.test(masked)) {
      return code;
    }

    if (typeof this.realm.context.__edgeMutableNs !== 'function') {
      this.realm.context.__edgeMutableNs = (rawNs) => {
        const overrides = Object.create(null);
        const deleted = new Set();
        return new Proxy(overrides, {
          get(target, prop, receiver) {
            if (deleted.has(prop)) return undefined;
            if (Object.prototype.hasOwnProperty.call(target, prop)) {
              return Reflect.get(target, prop, receiver);
            }
            return rawNs[prop];
          },
          set(target, prop, value) {
            deleted.delete(prop);
            target[prop] = value;
            return true;
          },
          defineProperty(target, prop, desc) {
            deleted.delete(prop);
            return Reflect.defineProperty(target, prop, { ...desc, configurable: true });
          },
          deleteProperty(target, prop) {
            delete target[prop];
            if (prop in rawNs) {
              // Restoring a spy deletes override to fall back to live rawNs binding
              return true;
            }
            deleted.add(prop);
            return true;
          },
          has(target, prop) {
            if (deleted.has(prop)) return false;
            return prop in target || prop in rawNs;
          },
          ownKeys(target) {
            const keys = new Set([...Reflect.ownKeys(rawNs), ...Reflect.ownKeys(target)]);
            for (const d of deleted) keys.delete(d);
            return Array.from(keys);
          },
          getOwnPropertyDescriptor(target, prop) {
            if (deleted.has(prop)) return undefined;
            if (Object.prototype.hasOwnProperty.call(target, prop)) {
              return Object.getOwnPropertyDescriptor(target, prop);
            }
            if (prop in rawNs) {
              return {
                configurable: true,
                enumerable: true,
                writable: true,
                value: rawNs[prop],
              };
            }
            return undefined;
          },
        });
      };
    }

    const nsImportRe = /(^|[\n;])([ \t]*)import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])[^'"]+\4\s*;?/g;
    const edits = [];
    let nm;
    let idx = 0;
    while ((nm = nsImportRe.exec(masked)) !== null) {
      const start = nm.index;
      const end = start + nm[0].length;
      const origMatch = code.slice(start, end);
      const specMatch = origMatch.match(/(['"][^'"]+['"])/);
      if (!specMatch) continue;
      const lead = nm[1];
      const indent = nm[2];
      const ident = nm[3];
      const tmp = `__edge_ns_${idx++}`;
      edits.push({
        start,
        end,
        replacement: `${lead}${indent}import * as ${tmp} from ${specMatch[1]}; const ${ident} = globalThis.__edgeMutableNs(${tmp});`,
      });
    }

    let out = code;
    for (let i = edits.length - 1; i >= 0; i -= 1) {
      const { start, end, replacement } = edits[i];
      out = out.slice(0, start) + replacement + out.slice(end);
    }
    return out;
  }

  async #buildAutoMockObject(specifier, referencingFilePath) {
    const fnFactory = () => (this.mockRegistry ? this.mockRegistry.fn() : () => undefined);
    const out = {};
    try {
      const resolved = resolveSpecifier(specifier, referencingFilePath, 'esm', this.alias, this.overlay);
      if (resolved.kind === 'file') {
        const compiled = this.#getCompiledSource(resolved.filePath);
        if (compiled.format === 'cjs') {
          const realVal = this.#loadCjsModule(resolved.filePath);
          if (typeof realVal === 'function') {
            const m = fnFactory();
            out.default = m;
            for (const k of Object.keys(realVal)) {
              out[k] = typeof realVal[k] === 'function' ? fnFactory() : realVal[k];
            }
            return out;
          }
          if (realVal && typeof realVal === 'object') {
            for (const [k, v] of Object.entries(realVal)) {
              out[k] = typeof v === 'function' ? fnFactory() : v;
            }
            if (!('default' in out)) out.default = out;
            return out;
          }
        } else if (compiled.format === 'esm') {
          // Extract static export names quickly without evaluating side effects
          const hasDefault = /\bexport\s+default\b/.test(compiled.code);
          if (hasDefault) out.default = fnFactory();
          const namedRe = /\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g;
          let nm;
          while ((nm = namedRe.exec(compiled.code)) !== null) {
            out[nm[1]] = fnFactory();
          }
          const listRe = /\bexport\s*\{([^}]+)\}/g;
          let lm;
          while ((lm = listRe.exec(compiled.code)) !== null) {
            for (const part of lm[1].split(',')) {
              const seg = part.trim();
              if (!seg) continue;
              const asParts = seg.split(/\s+as\s+/);
              const expName = (asParts[1] || asParts[0]).trim();
              if (expName && expName !== 'default') out[expName] = fnFactory();
              if (expName === 'default') out.default = fnFactory();
            }
          }
          return out;
        }
      }
    } catch {
      // Fallback to callable default mock
    }
    if (!('default' in out)) out.default = fnFactory();
    return out;
  }

  /**
   * Load and evaluate an entrypoint test file (ESM, CJS, or TS) inside this realm.
   */
  async loadEntry(filePath) {
    const abs = path.resolve(filePath);
    const compiled = this.#getCompiledSource(abs);
    if (compiled.format === 'esm') {
      let entryCode = this.#hoistModuleMocks(compiled.code, abs);
      entryCode = this.#wrapMutableEsmNamespaces(entryCode);
      const codeOverride = entryCode !== compiled.code ? entryCode : null;
      const mod = this.#createEsmModule(abs, codeOverride);
      if (mod.status === 'unlinked') {
        await mod.link((specifier, referencingModule) =>
          this.#resolveEsmDependency(specifier, this.#refPathFromModule(referencingModule, abs))
        );
      }
      await mod.evaluate();
      return mod.namespace;
    }
    return this.#loadCjsModule(abs);
  }

  #refPathFromModule(referencingModule, fallbackPath) {
    const id = referencingModule?.identifier;
    if (typeof id === 'string' && id.startsWith('file://')) {
      try {
        return fileURLToPath(id);
      } catch {
        return fallbackPath;
      }
    }
    return fallbackPath;
  }

  #getCompiledSource(filePath) {
    if (this.realm.ioContext.onActivity) this.realm.ioContext.onActivity();
    const abs = path.resolve(filePath);

    // Ephemeral remote CoW overlay takes precedence over disk & shared sourceCache
    if (this.overlay?.deleted?.has(abs)) {
      const err = new Error(`ENOENT: file deleted in remote CoW overlay '${abs}'`);
      err.code = 'ENOENT';
      throw err;
    }
    if (this.overlay?.files?.has(abs)) {
      const raw = this.overlay.files.get(abs);
      return transformSource(abs, raw, this.transformOptions);
    }

    const stat = fs.statSync(abs);
    const prev = this.sourceCache?.get(abs);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size && prev.modeKey === this._modeKey) {
      return prev.compiled;
    }
    const raw = fs.readFileSync(abs, 'utf8');
    const compiled = transformSource(abs, raw, this.transformOptions);
    if (this.sourceCache) {
      this.sourceCache.set(abs, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        modeKey: this._modeKey,
        compiled,
      });
    }
    return compiled;
  }

  #resolveMock(specifier, resolved) {
    if (this.moduleMocks.has(specifier)) {
      return this.moduleMocks.get(specifier);
    }
    if (resolved?.kind === 'file' && this.moduleMocks.has(resolved.filePath)) {
      return this.moduleMocks.get(resolved.filePath);
    }
    if (resolved?.kind === 'builtin' && this.moduleMocks.has(resolved.specifier)) {
      return this.moduleMocks.get(resolved.specifier);
    }
    return null;
  }

  #instantiateMock(mockDef) {
    return typeof mockDef === 'function' ? mockDef() : mockDef;
  }

  async #resolveEsmDependency(specifier, referencingFilePath) {
    // Direct mock before resolution (allows mocking nonexistent packages)
    if (this.moduleMocks.has(specifier)) {
      const cacheKey = `mock:${specifier}`;
      if (this.esmCache.has(cacheKey)) return this.esmCache.get(cacheKey);
      const mockDef = this.moduleMocks.get(specifier);
      const val = mockDef?.__edgeAutoMock
        ? await this.#buildAutoMockObject(mockDef.specifier, mockDef.parentFilePath || referencingFilePath)
        : await this.#instantiateMock(mockDef);
      const syn = this.#createSyntheticFromObject(val, `mock://${specifier}`);
      this.esmCache.set(cacheKey, syn);
      return syn;
    }

    const resolved = resolveSpecifier(specifier, referencingFilePath, 'esm', this.alias, this.overlay);
    const mockDef = this.#resolveMock(specifier, resolved);
    if (mockDef !== null) {
      const cacheKey = `mock:${resolved.filePath || resolved.specifier}`;
      if (this.esmCache.has(cacheKey)) return this.esmCache.get(cacheKey);
      const val = mockDef?.__edgeAutoMock
        ? await this.#buildAutoMockObject(mockDef.specifier, mockDef.parentFilePath || referencingFilePath)
        : await this.#instantiateMock(mockDef);
      const syn = this.#createSyntheticFromObject(val, `mock://${specifier}`);
      this.esmCache.set(cacheKey, syn);
      return syn;
    }

    if (resolved.kind === 'virtual') {
      const cacheKey = `virtual:${resolved.specifier}`;
      if (this.esmCache.has(cacheKey)) return this.esmCache.get(cacheKey);
      const exportsObj = this.virtualExports[resolved.specifier] || {};
      const syn = this.#createSyntheticFromObject(exportsObj, resolved.specifier);
      this.esmCache.set(cacheKey, syn);
      return syn;
    }

    if (resolved.kind === 'builtin') {
      const cacheKey = `builtin:${resolved.specifier}`;
      if (this.esmCache.has(cacheKey)) return this.esmCache.get(cacheKey);
      const modObj = this.#loadBuiltin(resolved.specifier);
      const syn = this.#createSyntheticFromObject(modObj, resolved.specifier);
      this.esmCache.set(cacheKey, syn);
      return syn;
    }

    // File module
    const filePath = resolved.filePath;
    if (this.onDependencyLoaded) this.onDependencyLoaded(filePath);

    const compiled = this.#getCompiledSource(filePath);
    if (compiled.format === 'json') {
      const cacheKey = `json:${filePath}`;
      if (this.esmCache.has(cacheKey)) return this.esmCache.get(cacheKey);
      const parsed = JSON.parse(compiled.code);
      const syn = new vm.SyntheticModule(
        ['default'],
        function () {
          this.setExport('default', parsed);
        },
        { context: this.realm.context, identifier: pathToFileURL(filePath).href }
      );
      this.esmCache.set(cacheKey, syn);
      return syn;
    }

    if (compiled.format === 'cjs') {
      const cacheKey = `cjs-bridge:${filePath}`;
      if (this.esmCache.has(cacheKey)) return this.esmCache.get(cacheKey);
      const cjsExports = this.#loadCjsModule(filePath);
      const syn = this.#createSyntheticFromObject(cjsExports, pathToFileURL(filePath).href);
      this.esmCache.set(cacheKey, syn);
      return syn;
    }

    return this.#createEsmModule(filePath);
  }

  #createEsmModule(filePath, codeOverride = null) {
    if (!codeOverride && this.esmCache.has(filePath)) {
      return this.esmCache.get(filePath);
    }

    const compileStartNs = process.hrtime.bigint();
    const compiled = this.#getCompiledSource(filePath);
    const sourceCode = codeOverride ?? compiled.code;
    const fileUrl = pathToFileURL(filePath).href;
    const cacheKeyHash = codeOverride
      ? `${shortHash(sourceCode)}_${shortHash(fileUrl)}`
      : `${compiled.contentHash}_${shortHash(fileUrl)}`;
    const cachedData = this.bytecodeCache?.get('esm', cacheKeyHash) || undefined;

    const loader = this;
    const modOpts = {
      context: this.realm.context,
      identifier: fileUrl,
      initializeImportMeta(meta) {
        meta.url = fileUrl;
        meta.filename = filePath;
        meta.dirname = path.dirname(filePath);
        meta.resolve = (spec) => {
          const r = resolveSpecifier(spec, filePath, 'esm', loader.alias, loader.overlay);
          return r.kind === 'file' ? pathToFileURL(r.filePath).href : r.specifier;
        };
      },
      async importModuleDynamically(specifier) {
        const dep = await loader.#resolveEsmDependency(specifier, filePath);
        if (dep.status === 'unlinked') {
          await dep.link((childSpec, refMod) =>
            loader.#resolveEsmDependency(childSpec, loader.#refPathFromModule(refMod, filePath))
          );
        }
        if (dep.status === 'linked') {
          await dep.evaluate();
        }
        return dep;
      },
    };

    let mod;
    let usedCache = Boolean(cachedData);
    if (cachedData) {
      try {
        mod = new vm.SourceTextModule(sourceCode, { ...modOpts, cachedData });
      } catch {
        // V8 SourceTextModule throws synchronously when a cachedData buffer is rejected
        this.bytecodeCache?.recordRejected();
        usedCache = false;
        mod = new vm.SourceTextModule(sourceCode, modOpts);
      }
    } else {
      mod = new vm.SourceTextModule(sourceCode, modOpts);
    }

    // Produce V8 bytecode cache on cache miss or rejection
    if (!usedCache && this.bytecodeCache?.enabled) {
      try {
        const produced = mod.createCachedData();
        if (produced && produced.byteLength > 0) {
          this.bytecodeCache.set('esm', cacheKeyHash, produced);
          if (this.onCacheProduced) {
            this.onCacheProduced('esm', cacheKeyHash, produced);
          }
        }
      } catch {
        // Ignore bytecode generation edge cases
      }
    }

    this.stats.compileTimeUs += Number(process.hrtime.bigint() - compileStartNs) / 1000;
    this.stats.modulesLoaded += 1;
    this.stats.esmModules += 1;

    this.esmCache.set(filePath, mod);
    return mod;
  }

  getCompiledSource(filePath) {
    return this.#getCompiledSource(filePath);
  }

  resolveAbsolute(specifier, parentFilePath) {
    const resolved = resolveSpecifier(specifier, parentFilePath, 'esm', this.alias, this.overlay);
    return resolved.kind === 'file' ? resolved.filePath : null;
  }

  instantiateMock(mockDef) {
    return this.#instantiateMock(mockDef);
  }

  loadBuiltin(specifier) {
    return this.#loadBuiltin(specifier);
  }

  loadCjsDirect(filePath, parentModule = null) {
    return this.#loadCjsModule(filePath, parentModule, { bypassVendorPool: true });
  }

  #loadCjsModule(filePath, parentModule = null, { bypassVendorPool = false } = {}) {
    if (this.cjsCache.has(filePath)) {
      return this.cjsCache.get(filePath).exports;
    }

    if (!bypassVendorPool && this.vendorPool && this.vendorPool.canCache(filePath, this.moduleMocks, this.overlay)) {
      const exportsVal = this.vendorPool.loadCjs(filePath, {
        envKind: this.envKind,
        getCompiledSource: (fp) => this.#getCompiledSource(fp),
        bytecodeCache: this.bytecodeCache,
        onCacheProduced: this.onCacheProduced,
        loader: this,
        parentModule,
      });
      this.cjsCache.set(filePath, { id: filePath, filename: filePath, exports: exportsVal, loaded: true });
      return exportsVal;
    }

    const compileStartNs = process.hrtime.bigint();
    const compiled = this.#getCompiledSource(filePath);

    if (compiled.format === 'json') {
      const parsed = JSON.parse(compiled.code);
      this.cjsCache.set(filePath, { id: filePath, filename: filePath, exports: parsed, loaded: true });
      return parsed;
    }

    // Node 22 supports synchronous require() of ESM-only packages (e.g. inside node_modules)
    if (compiled.format === 'esm') {
      const loaded = hostRequire(filePath);
      this.cjsCache.set(filePath, { id: filePath, filename: filePath, exports: loaded, loaded: true });
      return loaded;
    }

    const cjsModule = {
      id: filePath,
      filename: filePath,
      path: path.dirname(filePath),
      exports: {},
      parent: parentModule,
      loaded: false,
      children: [],
      paths: moduleApi._nodeModulePaths ? moduleApi._nodeModulePaths(path.dirname(filePath)) : [],
    };
    const localRequire = this.#createRequireForFile(filePath, cjsModule);
    cjsModule.require = localRequire;
    if (parentModule && Array.isArray(parentModule.children)) {
      parentModule.children.push(cjsModule);
    }
    this.cjsCache.set(filePath, cjsModule);
    if (!this._cjsEntryModule) this._cjsEntryModule = cjsModule;

    const cachedData = this.bytecodeCache?.get('cjs', compiled.contentHash) || undefined;
    const loader = this;
    const dynamicImport = async (specifier) => {
      const dep = await loader.#resolveEsmDependency(specifier, filePath);
      if (dep.status === 'unlinked') {
        await dep.link((childSpec, refMod) =>
          loader.#resolveEsmDependency(childSpec, loader.#refPathFromModule(refMod, filePath))
        );
      }
      if (dep.status === 'linked') {
        await dep.evaluate();
      }
      return dep;
    };

    let wrapperFn = vm.compileFunction(
      compiled.code,
      ['exports', 'require', 'module', '__filename', '__dirname'],
      {
        filename: filePath,
        parsingContext: this.realm.context,
        produceCachedData: !cachedData && Boolean(this.bytecodeCache?.enabled),
        cachedData,
        importModuleDynamically: dynamicImport,
      }
    );

    if (cachedData && wrapperFn.cachedDataRejected) {
      this.bytecodeCache?.recordRejected();
      wrapperFn = vm.compileFunction(
        compiled.code,
        ['exports', 'require', 'module', '__filename', '__dirname'],
        {
          filename: filePath,
          parsingContext: this.realm.context,
          produceCachedData: Boolean(this.bytecodeCache?.enabled),
          importModuleDynamically: dynamicImport,
        }
      );
    }

    if (wrapperFn.cachedData && wrapperFn.cachedData.byteLength > 0 && this.bytecodeCache?.enabled) {
      this.bytecodeCache.set('cjs', compiled.contentHash, wrapperFn.cachedData);
      if (this.onCacheProduced) {
        this.onCacheProduced('cjs', compiled.contentHash, wrapperFn.cachedData);
      }
    }

    this.stats.compileTimeUs += Number(process.hrtime.bigint() - compileStartNs) / 1000;
    this.stats.modulesLoaded += 1;
    this.stats.cjsModules += 1;

    wrapperFn.call(
      cjsModule.exports,
      cjsModule.exports,
      localRequire,
      cjsModule,
      filePath,
      path.dirname(filePath)
    );
    cjsModule.loaded = true;
    return cjsModule.exports;
  }

  createRequire(parentFilePath) {
    return this.#createRequireForFile(parentFilePath, null);
  }

  #createRequireForFile(parentFilePath, parentModule = null) {
    const loader = this;
    if (!this._cjsCacheProxy) {
      this._cjsCacheProxy = new Proxy(Object.create(null), {
        get: (_, key) => (typeof key === 'string' ? loader.cjsCache.get(key) : undefined),
        set: (_, key, val) => {
          if (typeof key === 'string') loader.cjsCache.set(key, val);
          return true;
        },
        deleteProperty: (_, key) => {
          if (typeof key === 'string') loader.cjsCache.delete(key);
          return true;
        },
        has: (_, key) => typeof key === 'string' && loader.cjsCache.has(key),
        ownKeys: () => Array.from(loader.cjsCache.keys()),
        getOwnPropertyDescriptor: (_, key) =>
          typeof key === 'string' && loader.cjsCache.has(key)
            ? { configurable: true, enumerable: true, value: loader.cjsCache.get(key) }
            : undefined,
      });
    }

    const req = function edgeRequire(specifier) {
      if (loader.moduleMocks.has(specifier)) {
        return loader.#instantiateMock(loader.moduleMocks.get(specifier));
      }
      const resolved = resolveSpecifier(specifier, parentFilePath, 'cjs', loader.alias, loader.overlay);
      const mockDef = loader.#resolveMock(specifier, resolved);
      if (mockDef !== null) {
        return loader.#instantiateMock(mockDef);
      }
      if (resolved.kind === 'virtual') {
        return loader.virtualExports[resolved.specifier] || {};
      }
      if (resolved.kind === 'builtin') {
        return loader.#loadBuiltin(resolved.specifier);
      }
      if (loader.onDependencyLoaded) loader.onDependencyLoaded(resolved.filePath);
      return loader.#loadCjsModule(resolved.filePath, parentModule);
    };

    req.resolve = (specifier) => {
      const resolved = resolveSpecifier(specifier, parentFilePath, 'cjs', loader.alias, loader.overlay);
      return resolved.kind === 'file' ? resolved.filePath : resolved.specifier;
    };
    req.cache = this._cjsCacheProxy;
    req.main = this._cjsEntryModule || parentModule;
    return req;
  }

  #loadBuiltin(specifier) {
    if (this.builtinCache.has(specifier)) {
      return this.builtinCache.get(specifier);
    }

    let modObj;
    switch (specifier) {
      case 'node:fs':
        modObj = this._nodeFs.fs;
        break;
      case 'node:fs/promises':
        modObj = this._nodeFs.fsPromises;
        break;
      case 'node:process':
        modObj = this.realm.processShim;
        break;
      case 'node:test':
        modObj = this.virtualExports['node:test'] || this.virtualExports['edge:test'] || {};
        break;
      case 'node:timers':
        modObj = {
          setTimeout: this.realm.ioContext.setTimeout,
          clearTimeout: this.realm.ioContext.clearTimeout,
          setInterval: this.realm.ioContext.setInterval,
          clearInterval: this.realm.ioContext.clearInterval,
          setImmediate: this.realm.ioContext.setImmediate,
          clearImmediate: this.realm.ioContext.clearImmediate,
        };
        break;
      case 'node:timers/promises':
        modObj = this.#createTimersPromisesShim();
        break;
      case 'node:http':
        modObj = this.#createPolicyCheckedHttp(http, 'http:');
        break;
      case 'node:https':
        modObj = this.#createPolicyCheckedHttp(https, 'https:');
        break;
      default:
        modObj = hostRequire(specifier);
        break;
    }

    this.builtinCache.set(specifier, modObj);
    return modObj;
  }

  #createTimersPromisesShim() {
    const io = this.realm.ioContext;
    return {
      setTimeout: (delay = 0, value = undefined, options = {}) =>
        new Promise((resolve, reject) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            return reject(signal.reason || new DOMException('The operation was aborted', 'AbortError'));
          }
          const h = io.setTimeout(() => resolve(value), delay);
          if (signal) {
            signal.addEventListener(
              'abort',
              () => {
                io.clearTimeout(h);
                reject(signal.reason || new DOMException('The operation was aborted', 'AbortError'));
              },
              { once: true }
            );
          }
        }),
      setImmediate: (value = undefined) =>
        new Promise((resolve) => {
          io.setImmediate(() => resolve(value));
        }),
    };
  }

  #createPolicyCheckedHttp(nativeMod, defaultProtocol) {
    const network = this.realm.network;
    const checkUrl = (urlOrOpts) => {
      let urlStr;
      if (typeof urlOrOpts === 'string') {
        urlStr = urlOrOpts;
      } else if (urlOrOpts instanceof URL) {
        urlStr = urlOrOpts.href;
      } else if (urlOrOpts && typeof urlOrOpts === 'object') {
        const proto = urlOrOpts.protocol || defaultProtocol;
        const host = urlOrOpts.hostname || urlOrOpts.host || 'localhost';
        const port = urlOrOpts.port ? `:${urlOrOpts.port}` : '';
        const p = urlOrOpts.path || '/';
        urlStr = `${proto}//${host}${port}${p}`;
      } else {
        return;
      }
      if (!network.checkHostAllowed(urlStr)) {
        const err = new Error(
          `${ERROR_CODES.NETWORK_BLOCKED}: Outbound ${defaultProtocol}// request to "${urlStr}" denied by isolate network policy ("${network.policy}").`
        );
        err.code = ERROR_CODES.NETWORK_BLOCKED;
        throw err;
      }
    };

    return {
      ...nativeMod,
      request(urlOrOpts, ...rest) {
        checkUrl(urlOrOpts);
        return nativeMod.request(urlOrOpts, ...rest);
      },
      get(urlOrOpts, ...rest) {
        checkUrl(urlOrOpts);
        return nativeMod.get(urlOrOpts, ...rest);
      },
    };
  }

  #createSyntheticFromObject(obj, identifier) {
    const isPlainExports = obj !== null && (typeof obj === 'object' || typeof obj === 'function');
    const keys = isPlainExports
      ? Array.from(new Set(['default', ...Object.keys(obj).filter((k) => k !== 'default' && isValidIdentifier(k))]))
      : ['default'];

    return new vm.SyntheticModule(
      keys,
      function () {
        if (isPlainExports && 'default' in obj && Object.prototype.hasOwnProperty.call(obj, 'default')) {
          this.setExport('default', obj.default);
        } else {
          this.setExport('default', obj);
        }
        for (const k of keys) {
          if (k === 'default') continue;
          this.setExport(k, obj[k]);
        }
      },
      { context: this.realm.context, identifier }
    );
  }
}

function isValidIdentifier(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && name !== '__proto__';
}

function shortHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function normalizeLoaderOverlay(overlay) {
  if (!overlay || typeof overlay !== 'object') return null;
  const files = new Map();
  if (overlay.files instanceof Map) {
    for (const [k, v] of overlay.files.entries()) {
      files.set(path.resolve(k), String(v));
    }
  } else if (overlay.files && typeof overlay.files === 'object') {
    for (const [k, v] of Object.entries(overlay.files)) {
      files.set(path.resolve(k), String(v));
    }
  }
  const deleted = new Set();
  if (overlay.deleted instanceof Set) {
    for (const p of overlay.deleted) deleted.add(path.resolve(p));
  } else if (Array.isArray(overlay.deleted)) {
    for (const p of overlay.deleted) deleted.add(path.resolve(p));
  }
  if (files.size === 0 && deleted.size === 0) return null;
  return { files, deleted };
}

function findMatchingParen(src, openIdx) {
  if (openIdx < 0 || src[openIdx] !== '(') return -1;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (inSingle && ch === "'") {
        inSingle = false;
      } else if (inDouble && ch === '"') {
        inDouble = false;
      } else if (inTemplate && ch === '`') {
        inTemplate = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Length-preserving masker that replaces comment bodies and string/template interiors
 * with spaces (preserving newlines and outer quote chars) so lightweight regex scans
 * never falsely match commented-out `vi.mock()` or `import * as` inside strings.
 */
function maskCommentsAndStrings(src) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ' ';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += '  ';
        i += 1;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      if (escaped) {
        escaped = false;
        out += ch === '\n' ? '\n' : ' ';
      } else if (ch === '\\') {
        escaped = true;
        out += ' ';
      } else if (inSingle && ch === "'") {
        inSingle = false;
        out += "'";
      } else if (inDouble && ch === '"') {
        inDouble = false;
        out += '"';
      } else if (inTemplate && ch === '`') {
        inTemplate = false;
        out += '`';
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '  ';
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += "'";
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += '"';
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      out += '`';
      continue;
    }
    out += ch;
  }
  return out;
}

