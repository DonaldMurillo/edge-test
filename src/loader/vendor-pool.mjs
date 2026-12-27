import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import moduleApi from 'node:module';
import { resolveSpecifier } from './module-resolver.mjs';

const hostRequire = moduleApi.createRequire(import.meta.url);

/**
 * Stateless, heavy third-party CJS packages inside `node_modules` that are safe to compile
 * and evaluate ONCE per warm V8 Isolate (keyed by environment kind) while dynamically delegating
 * timers, Date, fetch, console, process, window, and document to the currently executing realm.
 *
 * Workspace packages (monorepo symlinks outside `node_modules`), user source files, and test
 * harnesses like `@testing-library/react` (which registers per-file `afterEach(cleanup)`) stay
 * 100% per-realm so zero cross-file state can bleed.
 */
const SAFE_VENDOR_PACKAGES = new Set([
  'react-is',
  'prop-types',
  'object-assign',
  'loose-envify',
  'aria-query',
  'dom-accessibility-api',
  'pretty-format',
  'lz-string',
  'css.escape',
  '@adobe/css-tools',
  'picocolors',
  'ansi-styles',
  'redent',
  'immer',
  'reselect',
  'redux',
  'redux-thunk',
  '@testing-library/user-event',
]);

const DYNAMIC_DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'screen',
  'localStorage',
  'sessionStorage',
  'Element',
  'HTMLElement',
  'HTMLUnknownElement',
  'HTMLDivElement',
  'HTMLSpanElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLOptionElement',
  'HTMLFormElement',
  'HTMLButtonElement',
  'HTMLAnchorElement',
  'HTMLLabelElement',
  'HTMLIFrameElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'Document',
  'DocumentFragment',
  'ShadowRoot',
  'Event',
  'EventTarget',
  'CustomEvent',
  'UIEvent',
  'MouseEvent',
  'PointerEvent',
  'KeyboardEvent',
  'InputEvent',
  'FocusEvent',
  'SubmitEvent',
  'ClipboardEvent',
  'MutationObserver',
  'ResizeObserver',
  'IntersectionObserver',
  'DOMException',
  'NodeFilter',
  'Range',
  'Selection',
  'getComputedStyle',
  'getSelection',
  'matchMedia',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
];

const realpathCache = new Map();

function safeRealpath(filePath) {
  if (realpathCache.has(filePath)) return realpathCache.get(filePath);
  let resolved = filePath;
  try {
    resolved = fs.realpathSync(filePath);
  } catch {
    resolved = path.resolve(filePath);
  }
  if (realpathCache.size > 4096) realpathCache.clear();
  realpathCache.set(filePath, resolved);
  return resolved;
}

/**
 * Extract the npm package name from a path inside `node_modules`, returning null if the
 * file's realpath is not inside `node_modules` (e.g. monorepo workspace symlinks).
 */
export function extractVendorPackageName(filePath) {
  const real = safeRealpath(filePath);
  const marker = `${path.sep}node_modules${path.sep}`;
  const idx = real.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = real.slice(idx + marker.length);
  const parts = rest.split(path.sep);
  if (parts.length < 2) return null;
  if (parts[0].startsWith('@') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

export function isCacheableVendorPath(filePath) {
  const pkg = extractVendorPackageName(filePath);
  return pkg !== null && SAFE_VENDOR_PACKAGES.has(pkg);
}

/**
 * Warm-isolate CJS Vendor Pool.
 * Holds one lightweight `vm.Context` per environment kind (`node` / `jsdom` / `happy-dom`)
 * whose dynamic globals delegate transparently to whichever isolated realm is currently active
 * inside this single-threaded isolate worker.
 */
export function createVendorCjsPool() {
  const buckets = new Map();

  function getOrCreateBucket(envKind, activeRef) {
    const key = envKind || 'node';
    if (buckets.has(key)) return buckets.get(key);

    const dynamicDate = new Proxy(Date, {
      construct(_, args) {
        const D = activeRef.current?.context?.Date || Date;
        return new D(...args);
      },
      apply(_, _thisArg, args) {
        const D = activeRef.current?.context?.Date || Date;
        return D(...args);
      },
      get(_, prop) {
        const D = activeRef.current?.context?.Date || Date;
        const val = D[prop];
        return typeof val === 'function' ? val.bind(D) : val;
      },
    });

    const dynamicPerf = new Proxy(performance, {
      get(_, prop) {
        const p = activeRef.current?.context?.performance || performance;
        const val = p[prop];
        return typeof val === 'function' ? val.bind(p) : val;
      },
    });

    const dynamicConsole = new Proxy(console, {
      get(_, prop) {
        const c = activeRef.current?.consoleCapture?.console || console;
        const val = c[prop];
        return typeof val === 'function' ? val.bind(c) : val;
      },
    });

    const dynamicProcess = new Proxy(process, {
      get(_, prop) {
        const p = activeRef.current?.processShim || process;
        const val = p[prop];
        return typeof val === 'function' ? val.bind(p) : val;
      },
      set(_, prop, val) {
        const p = activeRef.current?.processShim;
        if (p) p[prop] = val;
        return true;
      },
    });

    const vendorSetTimeout = (...args) => (activeRef.current?.ioContext?.setTimeout || setTimeout)(...args);
    Object.defineProperty(vendorSetTimeout, '_isMockFunction', {
      get: () => Boolean(activeRef.current?.clock?.isFake?.()),
      enumerable: true,
      configurable: true,
    });

    const sandbox = {
      setTimeout: vendorSetTimeout,
      clearTimeout: (...args) => (activeRef.current?.ioContext?.clearTimeout || clearTimeout)(...args),
      setInterval: (...args) => (activeRef.current?.ioContext?.setInterval || setInterval)(...args),
      clearInterval: (...args) => (activeRef.current?.ioContext?.clearInterval || clearInterval)(...args),
      setImmediate: (...args) => (activeRef.current?.ioContext?.setImmediate || setImmediate)(...args),
      clearImmediate: (...args) => (activeRef.current?.ioContext?.clearImmediate || clearImmediate)(...args),
      queueMicrotask: (fn) =>
        queueMicrotask(() => {
          if (!activeRef.current?.ioContext?.disposed) fn();
        }),
      Date: dynamicDate,
      performance: dynamicPerf,
      console: dynamicConsole,
      process: dynamicProcess,
      fetch: (...args) => (activeRef.current?.context?.fetch || fetch)(...args),
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Headers,
      Request,
      Response,
      ReadableStream,
      WritableStream,
      TransformStream,
      Blob,
      File: globalThis.File,
      FormData: globalThis.FormData,
      MessageChannel,
      MessagePort,
      structuredClone,
      atob,
      btoa,
      crypto: globalThis.crypto,
      WebAssembly,
    };

    if (key !== 'node') {
      for (const prop of DYNAMIC_DOM_GLOBALS) {
        Object.defineProperty(sandbox, prop, {
          enumerable: true,
          configurable: true,
          get() {
            return activeRef.current?.context?.[prop];
          },
          set(val) {
            if (activeRef.current?.context) {
              activeRef.current.context[prop] = val;
            }
          },
        });
      }
    }

    const context = vm.createContext(sandbox, {
      name: `edge-vendor-pool:${key}`,
    });
    context.global = context;
    context.globalThis = context;
    context.self = context;

    const bucket = {
      envKind: key,
      context,
      cjsCache: new Map(),
      hits: 0,
      misses: 0,
    };
    buckets.set(key, bucket);
    return bucket;
  }

  return {
    activeRef: { current: null },

    setActiveRealm(realm, loader) {
      this.activeRef.current = realm ? { ...realm, loader } : null;
    },

    clearActiveRealm() {
      this.activeRef.current = null;
    },

    canCache(filePath, moduleMocks, overlay) {
      if (!isCacheableVendorPath(filePath)) return false;
      if (overlay?.files?.has(filePath) || overlay?.deleted?.has(filePath)) return false;
      if (moduleMocks && moduleMocks.size > 0) {
        const pkg = extractVendorPackageName(filePath);
        if (pkg && moduleMocks.has(pkg)) return false;
        if (moduleMocks.has(filePath)) return false;
      }
      return true;
    },

    loadCjs(filePath, { envKind, getCompiledSource, bytecodeCache, onCacheProduced, loader, parentModule = null }) {
      const bucket = getOrCreateBucket(envKind, this.activeRef);
      if (bucket.cjsCache.has(filePath)) {
        bucket.hits += 1;
        return bucket.cjsCache.get(filePath).exports;
      }
      bucket.misses += 1;

      const compiled = getCompiledSource(filePath);
      if (compiled.format === 'json') {
        const parsed = JSON.parse(compiled.code);
        bucket.cjsCache.set(filePath, { id: filePath, filename: filePath, exports: parsed, loaded: true });
        return parsed;
      }
      if (compiled.format === 'esm') {
        const loaded = hostRequire(filePath);
        bucket.cjsCache.set(filePath, { id: filePath, filename: filePath, exports: loaded, loaded: true });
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

      const activeRef = this.activeRef;
      const pool = this;
      const vendorRequire = function vendorCjsRequire(specifier) {
        const curLoader = activeRef.current?.loader || loader;
        if (curLoader.moduleMocks.has(specifier)) {
          return curLoader.instantiateMock(curLoader.moduleMocks.get(specifier));
        }
        const resolved = resolveSpecifier(specifier, filePath, 'cjs', curLoader.alias, curLoader.overlay);
        if (resolved.kind === 'virtual') {
          return curLoader.virtualExports[resolved.specifier] || {};
        }
        if (resolved.kind === 'builtin') {
          return curLoader.loadBuiltin(resolved.specifier);
        }
        if (pool.canCache(resolved.filePath, curLoader.moduleMocks, curLoader.overlay)) {
          return pool.loadCjs(resolved.filePath, {
            envKind,
            getCompiledSource: (fp) => curLoader.getCompiledSource(fp),
            bytecodeCache: curLoader.bytecodeCache,
            onCacheProduced: curLoader.onCacheProduced,
            loader: curLoader,
            parentModule: cjsModule,
          });
        }
        return curLoader.loadCjsDirect(resolved.filePath, cjsModule);
      };
      vendorRequire.resolve = (specifier) => {
        const curLoader = activeRef.current?.loader || loader;
        const resolved = resolveSpecifier(specifier, filePath, 'cjs', curLoader.alias, curLoader.overlay);
        return resolved.kind === 'file' ? resolved.filePath : resolved.specifier;
      };
      cjsModule.require = vendorRequire;
      bucket.cjsCache.set(filePath, cjsModule);

      const cachedData = bytecodeCache?.get('cjs', compiled.contentHash) || undefined;
      let wrapperFn = vm.compileFunction(
        compiled.code,
        ['exports', 'require', 'module', '__filename', '__dirname'],
        {
          filename: filePath,
          parsingContext: bucket.context,
          produceCachedData: !cachedData && Boolean(bytecodeCache?.enabled),
          cachedData,
        }
      );

      if (cachedData && wrapperFn.cachedDataRejected) {
        bytecodeCache?.recordRejected();
        wrapperFn = vm.compileFunction(
          compiled.code,
          ['exports', 'require', 'module', '__filename', '__dirname'],
          {
            filename: filePath,
            parsingContext: bucket.context,
            produceCachedData: Boolean(bytecodeCache?.enabled),
          }
        );
      }

      if (wrapperFn.cachedData && wrapperFn.cachedData.byteLength > 0 && bytecodeCache?.enabled) {
        bytecodeCache.set('cjs', compiled.contentHash, wrapperFn.cachedData);
        if (onCacheProduced) {
          onCacheProduced('cjs', compiled.contentHash, wrapperFn.cachedData);
        }
      }

      wrapperFn.call(cjsModule.exports, cjsModule.exports, vendorRequire, cjsModule, filePath, path.dirname(filePath));
      cjsModule.loaded = true;
      return cjsModule.exports;
    },

    clear() {
      buckets.clear();
    },
  };
}
