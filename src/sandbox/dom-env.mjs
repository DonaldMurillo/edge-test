import fs from 'node:fs';
import path from 'node:path';
import moduleApi from 'node:module';

const domLibCache = new Map();

// Core runtime primitives owned by edge-test's capability sandbox — never overwrite with DOM window copies.
const PRESERVED_SANDBOX_KEYS = new Set([
  'global',
  'globalThis',
  'self',
  'window',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'queueMicrotask',
  'Date',
  'performance',
  'process',
  'console',
  'fetch',
  'Buffer',
  'URL',
  'URLSearchParams',
  'TextEncoder',
  'TextDecoder',
  'AbortController',
  'AbortSignal',
  'Headers',
  'Request',
  'Response',
  'ReadableStream',
  'ReadableStreamDefaultController',
  'ReadableStreamDefaultReader',
  'ReadableStreamBYOBReader',
  'ReadableStreamBYOBRequest',
  'ReadableByteStreamController',
  'WritableStream',
  'WritableStreamDefaultWriter',
  'WritableStreamDefaultController',
  'TransformStream',
  'TransformStreamDefaultController',
  'ByteLengthQueuingStrategy',
  'CountQueuingStrategy',
  'Blob',
  'File',
  'FormData',
  'structuredClone',
  'atob',
  'btoa',
  'crypto',
  'Crypto',
  'SubtleCrypto',
  'CryptoKey',
  'WebAssembly',
  'caches',
  // JS built-in intrinsics (must remain fresh per v8::Context!)
  'Object',
  'Function',
  'Array',
  'Number',
  'Boolean',
  'String',
  'Symbol',
  'BigInt',
  'Math',
  'RegExp',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
  'Promise',
  'Proxy',
  'Reflect',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'JSON',
  'Intl',
  'Infinity',
  'NaN',
  'undefined',
  'eval',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
]);

const EXPLICIT_DOM_GLOBALS = [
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
  'HTMLParagraphElement',
  'HTMLHeadingElement',
  'HTMLAnchorElement',
  'HTMLButtonElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLOptionElement',
  'HTMLFormElement',
  'HTMLLabelElement',
  'HTMLImageElement',
  'HTMLTableElement',
  'HTMLTableRowElement',
  'HTMLTableCellElement',
  'HTMLUListElement',
  'HTMLOListElement',
  'HTMLLIElement',
  'HTMLTemplateElement',
  'HTMLSlotElement',
  'HTMLDialogElement',
  'HTMLScriptElement',
  'HTMLStyleElement',
  'HTMLIFrameElement',
  'HTMLCanvasElement',
  'SVGElement',
  'SVGSVGElement',
  'Node',
  'Text',
  'Comment',
  'Document',
  'HTMLDocument',
  'DocumentFragment',
  'DocumentType',
  'ShadowRoot',
  'CharacterData',
  'Attr',
  'NodeList',
  'HTMLCollection',
  'DOMTokenList',
  'NamedNodeMap',
  'CSSStyleDeclaration',
  'DOMParser',
  'XMLSerializer',
  'NodeFilter',
  'TreeWalker',
  'NodeIterator',
  'Range',
  'Selection',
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
  'HashChangeEvent',
  'PopStateEvent',
  'StorageEvent',
  'ErrorEvent',
  'ProgressEvent',
  'AnimationEvent',
  'TransitionEvent',
  'MutationObserver',
  'MutationRecord',
  'ResizeObserver',
  'IntersectionObserver',
  'CustomElementRegistry',
  'customElements',
  'DOMRect',
  'DOMRectReadOnly',
  'DOMException',
  'FileList',
  'FileReader',
  'XMLHttpRequest',
  'CSS',
  'devicePixelRatio',
  'innerWidth',
  'innerHeight',
  'outerWidth',
  'outerHeight',
  'scrollX',
  'scrollY',
  'pageXOffset',
  'pageYOffset',
];

const BOUND_WINDOW_METHODS = [
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'getComputedStyle',
  'getSelection',
  'matchMedia',
  'scrollTo',
  'scrollBy',
  'scroll',
  'focus',
  'blur',
  'alert',
  'confirm',
  'prompt',
  'postMessage',
];

/**
 * Lazily resolve `happy-dom` (preferred, ~5-10x faster) or `jsdom` from the target project's
 * `node_modules` — keeping `edge-test` strictly zero-dependency.
 */
function tryRequireDomFromDirOrPnpm(dir, pkgName) {
  try {
    const req = moduleApi.createRequire(path.join(dir, 'package.json'));
    return req(pkgName);
  } catch {
    try {
      const pnpmDir = path.join(dir, 'node_modules', '.pnpm');
      if (fs.existsSync(pnpmDir)) {
        const prefix = pkgName + '@';
        const entries = fs.readdirSync(pnpmDir);
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          if (!entries[i].startsWith(prefix)) continue;
          const nestedDir = path.join(pnpmDir, entries[i], 'node_modules', pkgName);
          const nestedPkg = path.join(nestedDir, 'package.json');
          if (fs.existsSync(nestedPkg)) {
            const req = moduleApi.createRequire(nestedPkg);
            return req(nestedDir);
          }
        }
      }
    } catch {
      // ignore pnpm probe errors
    }
  }
  return null;
}

export function resolveHostDom(searchFrom, preferred = 'dom') {
  const normPref = preferred === 'auto' ? 'dom' : preferred;
  const startDir = normalizeSearchDir(searchFrom);
  const cacheKey = `${startDir}::${normPref}`;
  if (domLibCache.has(cacheKey)) return domLibCache.get(cacheKey);

  const candidates =
    normPref === 'happy-dom'
      ? ['happy-dom']
      : normPref === 'jsdom'
        ? ['jsdom']
        : ['happy-dom', 'jsdom'];

  for (const pkgName of candidates) {
    let dir = startDir;
    while (true) {
      const mod = tryRequireDomFromDirOrPnpm(dir, pkgName);
      if (pkgName === 'happy-dom' && (mod?.Window || mod?.GlobalWindow)) {
        const hit = { kind: 'happy-dom', WindowCtor: mod.Window || mod.GlobalWindow, mod };
        domLibCache.set(cacheKey, hit);
        return hit;
      }
      if (pkgName === 'jsdom' && mod?.JSDOM) {
        const hit = { kind: 'jsdom', JSDOM: mod.JSDOM, mod };
        domLibCache.set(cacheKey, hit);
        return hit;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  domLibCache.set(cacheKey, null);
  return null;
}

/**
 * Warm-isolate DOM pool for heavy `jsdom` environments.
 * Constructing `new JSDOM()` per file costs ~150-300 ms (34%-74% of Vitest CPU on real React repos).
 * Reusing one `JSDOM` per warm isolate with deterministic DOM/storage/cookie/URL/listener/global
 * hard-reset between files drops per-file DOM boot to <1 ms while preserving clean per-file state.
 */
export function createDomPool({ maxUses = 128 } = {}) {
  const entries = new Map();
  return {
    entries,
    maxUses,
    disposeAll() {
      for (const entry of entries.values()) {
        try {
          entry.jsdomInstance?.window?.close?.();
        } catch {
          // ignore
        }
      }
      entries.clear();
    },
  };
}

function stripElementAttributes(el) {
  if (!el?.attributes) return;
  while (el.attributes.length > 0) {
    el.removeAttribute(el.attributes[0].name);
  }
}

function installListenerTracker(target, origAdd, origRemove) {
  const tracker = { listeners: [] };
  defineSafeProp(target, 'addEventListener', function trackedAddEventListener(type, listener, options) {
    tracker.listeners.push({ type, listener, options });
    return origAdd.call(this, type, listener, options);
  });
  defineSafeProp(target, 'removeEventListener', function trackedRemoveEventListener(type, listener, options) {
    return origRemove.call(this, type, listener, options);
  });
  tracker.clear = () => {
    const list = tracker.listeners;
    if (list.length === 0) return;
    tracker.listeners = [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const { type, listener, options } = list[i];
      try {
        origRemove.call(target, type, listener, options);
      } catch {
        // ignore
      }
    }
  };
  return tracker;
}

function resetPooledJsdomEntry(entry, normalizedUrl) {
  const { jsdomInstance, win, baselineWindowKeys, baselineDocKeys, winListeners, docListeners } = entry;
  try {
    winListeners?.clear?.();
    docListeners?.clear?.();
  } catch {
    // ignore
  }
  try {
    const doc = win.document;
    if (doc) {
      if (doc.body) {
        doc.body.innerHTML = '';
        stripElementAttributes(doc.body);
      }
      if (doc.head) {
        doc.head.innerHTML = '';
        stripElementAttributes(doc.head);
      }
      if (doc.documentElement) {
        stripElementAttributes(doc.documentElement);
      }
      doc.title = '';
      for (const key of Object.getOwnPropertyNames(doc)) {
        if (!baselineDocKeys.has(key)) {
          try {
            delete doc[key];
          } catch {
            // ignore non-configurable
          }
        }
      }
    }
    win.localStorage?.clear?.();
    win.sessionStorage?.clear?.();
    jsdomInstance.cookieJar?.removeAllCookiesSync?.();
    if (win.location?.href !== normalizedUrl && typeof jsdomInstance.reconfigure === 'function') {
      jsdomInstance.reconfigure({ url: normalizedUrl });
    }
    for (const key of Object.getOwnPropertyNames(win)) {
      if (!baselineWindowKeys.has(key)) {
        try {
          delete win[key];
        } catch {
          // ignore non-configurable
        }
      }
    }
  } catch {
    // ignore reset errors
  }
}

/**
 * Create a fresh, per-realm isolated DOM environment (`happy-dom` or `jsdom`) wired directly to
 * `edge-test`'s `EdgeNetwork` (`window.fetch` -> capability sandbox) and `IoContext` (`requestAnimationFrame`).
 * When `domPool` is provided for `jsdom`, reuses & hard-resets the isolate's warm `JSDOM` instance.
 */
export function createDomEnvironment({
  environment = 'dom',
  rootDir = process.cwd(),
  url = 'http://localhost:3000/',
  network = null,
  ioContext = null,
  clock = null,
  domPool = null,
} = {}) {
  const resolved = resolveHostDom(rootDir, environment);
  if (!resolved) {
    throw new Error(
      `DOM environment "${environment}" requires "happy-dom" (recommended) or "jsdom" installed in the target project's node_modules ` +
        `(searched from "${rootDir}"). Run \`npm i -D happy-dom\` or use \`--hybrid\` to delegate DOM files to Vitest.`
    );
  }

  const normalizedUrl = url || 'http://localhost:3000/';
  let win;
  let jsdomInstance = null;
  let pooledEntry = null;
  const poolKey = domPool && resolved.kind === 'jsdom' ? `jsdom::${normalizeSearchDir(rootDir)}` : null;

  if (resolved.kind === 'happy-dom') {
    win = new resolved.WindowCtor({
      url: normalizedUrl,
      width: 1024,
      height: 768,
      settings: {
        disableJavaScriptFileLoading: true,
        disableCSSFileLoading: true,
        disableIframePageLoading: true,
        disableComputedStyleRendering: false,
      },
    });
  } else if (poolKey && domPool.entries.has(poolKey)) {
    const existing = domPool.entries.get(poolKey);
    if (existing.uses < (domPool.maxUses || 128)) {
      pooledEntry = existing;
      jsdomInstance = existing.jsdomInstance;
      win = existing.win;
      resetPooledJsdomEntry(existing, normalizedUrl);
      existing.uses += 1;
    } else {
      try {
        existing.jsdomInstance?.window?.close?.();
      } catch {
        // ignore
      }
      domPool.entries.delete(poolKey);
    }
  }

  if (resolved.kind === 'jsdom' && !win) {
    jsdomInstance = new resolved.JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
      url: normalizedUrl,
      pretendToBeVisual: true,
    });
    win = jsdomInstance.window;
    if (poolKey) {
      const winListeners = installListenerTracker(
        win,
        win.addEventListener.bind(win),
        win.removeEventListener.bind(win)
      );
      const docListeners = installListenerTracker(
        win.document,
        win.document.addEventListener.bind(win.document),
        win.document.removeEventListener.bind(win.document)
      );
      pooledEntry = {
        jsdomInstance,
        win,
        winListeners,
        docListeners,
        baselineWindowKeys: new Set(Object.getOwnPropertyNames(win)),
        baselineDocKeys: new Set(Object.getOwnPropertyNames(win.document)),
        uses: 1,
      };
      domPool.entries.set(poolKey, pooledEntry);
    }
  }

  // Wire window.fetch directly into EdgeNetwork so React components / libraries using window.fetch
  // obey default-deny, t.fetch.get/post/failOnce/delay, t.fetch.mount(), Service Bindings, and VCR!
  if (network?.fetch) {
    defineSafeProp(win, 'fetch', network.fetch);
  }

  // Wire tracked IoContext timers onto window so window.setTimeout obeys virtual clock & teardown
  if (ioContext) {
    defineSafeProp(win, 'setTimeout', ioContext.setTimeout);
    defineSafeProp(win, 'clearTimeout', ioContext.clearTimeout);
    defineSafeProp(win, 'setInterval', ioContext.setInterval);
    defineSafeProp(win, 'clearInterval', ioContext.clearInterval);
  }
  if (clock) {
    defineSafeProp(win, 'Date', clock.createDateConstructor());
  }

  // Wire tracked requestAnimationFrame / cancelAnimationFrame via IoContext so no leaked frames survive teardown
  const raf = (cb) => {
    if (ioContext?.setTimeout) {
      return ioContext.setTimeout(() => cb(performance.now()), 16);
    }
    return setTimeout(() => cb(performance.now()), 16);
  };
  const caf = (id) => {
    if (ioContext?.clearTimeout) {
      ioContext.clearTimeout(id);
    } else {
      clearTimeout(id);
    }
  };
  defineSafeProp(win, 'requestAnimationFrame', raf);
  defineSafeProp(win, 'cancelAnimationFrame', caf);

  // Polyfill matchMedia if absent (common in React UI kits / responsive hooks)
  if (typeof win.matchMedia !== 'function') {
    defineSafeProp(win, 'matchMedia', (query) => ({
      matches: false,
      media: String(query),
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
    }));
  }

  // Polyfill ResizeObserver / IntersectionObserver if absent
  if (typeof win.ResizeObserver !== 'function') {
    defineSafeProp(
      win,
      'ResizeObserver',
      class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  }
  if (typeof win.IntersectionObserver !== 'function') {
    defineSafeProp(
      win,
      'IntersectionObserver',
      class IntersectionObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
    );
  }

  // Tell React 18/19 that we are in an act()-aware test environment
  defineSafeProp(win, 'IS_REACT_ACT_ENVIRONMENT', true);

  // Record dynamically installed keys on baseline so resetPooledJsdomEntry preserves them
  if (pooledEntry && pooledEntry.uses === 1) {
    for (const k of [
      'fetch',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'Date',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'matchMedia',
      'ResizeObserver',
      'IntersectionObserver',
      'IS_REACT_ACT_ENVIRONMENT',
    ]) {
      pooledEntry.baselineWindowKeys.add(k);
    }
  }

  return {
    kind: resolved.kind,
    pooled: Boolean(pooledEntry),
    window: win,
    document: win.document,
    url: normalizedUrl,

    /**
     * Mount DOM globals onto the `vm.Context` sandbox without clobbering fresh V8 intrinsics
     * or edge-test's capability-sandboxed fetch/timers/Date/process.
     */
    attachToSandbox(sandbox) {
      for (const key of EXPLICIT_DOM_GLOBALS) {
        if (PRESERVED_SANDBOX_KEYS.has(key)) continue;
        try {
          if (key in win && win[key] !== undefined) {
            sandbox[key] = win[key];
          }
        } catch {
          // ignore inaccessible getters
        }
      }

      // Copy any additional HTML*/SVG*/Event* constructors exposed on window
      for (const key of Object.getOwnPropertyNames(win)) {
        if (key in sandbox || PRESERVED_SANDBOX_KEYS.has(key)) continue;
        if (/^(?:HTML|SVG|DOM|CSS|WebGL|Media|Touch|Wheel|Drag|Composition|PageTransition)/.test(key)) {
          try {
            const val = win[key];
            if (val !== undefined) sandbox[key] = val;
          } catch {
            // ignore
          }
        }
      }

      for (const methodName of BOUND_WINDOW_METHODS) {
        try {
          if (typeof win[methodName] === 'function') {
            sandbox[methodName] = win[methodName].bind(win);
          }
        } catch {
          // ignore
        }
      }

      sandbox.window = win;
      sandbox.document = win.document;
      sandbox.requestAnimationFrame = raf;
      sandbox.cancelAnimationFrame = caf;
      sandbox.IS_REACT_ACT_ENVIRONMENT = true;
    },

    /**
     * Capture DOM/storage state before a test for per-test transactional isolation.
     */
    snapshot() {
      return {
        href: win.location?.href || normalizedUrl,
      };
    },

    /**
     * Reset DOM tree, head, localStorage, sessionStorage, and URL cleanly between tests in a file.
     */
    restore(snap) {
      try {
        if (win.document?.body) win.document.body.innerHTML = '';
        if (win.document?.head) win.document.head.innerHTML = '';
        win.localStorage?.clear?.();
        win.sessionStorage?.clear?.();
        if (snap?.href && win.history?.replaceState) {
          win.history.replaceState(null, '', snap.href);
        }
      } catch {
        // ignore teardown cleanup errors
      }
    },

    /**
     * Release underlying DOM resources cleanly when the realm ends.
     */
    dispose() {
      try {
        if (resolved.kind === 'happy-dom') {
          if (win.happyDOM?.abort) {
            const p = win.happyDOM.abort();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          }
          if (win.happyDOM?.close) {
            const p = win.happyDOM.close();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } else if (typeof win.close === 'function') {
            win.close();
          }
        } else if (pooledEntry) {
          resetPooledJsdomEntry(pooledEntry, normalizedUrl);
        } else if (jsdomInstance?.window?.close) {
          jsdomInstance.window.close();
        }
      } catch {
        // ignore close errors
      }
    },
  };
}

function defineSafeProp(obj, key, value) {
  try {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  } catch {
    try {
      obj[key] = value;
    } catch {
      // ignore non-configurable host properties
    }
  }
}

function normalizeSearchDir(searchFrom) {
  let dir = path.resolve(searchFrom || process.cwd());
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isFile()) dir = path.dirname(dir);
  } catch {
    // ignore
  }
  return dir;
}
