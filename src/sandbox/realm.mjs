import vm from 'node:vm';
import { EdgeClock } from './clock.mjs';
import { IoContext } from './io-context.mjs';
import { EdgeVFS } from './vfs.mjs';
import { EdgeNetwork } from './network.mjs';
import { createBindings } from './bindings.mjs';
import { createProcessShim } from './process-shim.mjs';
import { createConsoleCapture } from './console-capture.mjs';
import { createDomEnvironment } from './dom-env.mjs';

/**
 * Constructs a fresh isolated V8 Context Realm (`v8::Context`) inside a warm V8 Isolate.
 *
 * Every realm receives:
 *   - Fresh V8 built-in intrinsics (Object, Array, Map, Set, Promise, Error, ...)
 *     so prototype pollution and global mutations can NEVER cross test boundaries.
 *   - Scoped IoContext (tracked timers, intervals, waitUntil, auto-teardown).
 *   - Scoped EdgeClock (real, Cloudflare frozenClock, or fake timers).
 *   - Scoped Copy-on-Write VFS (`node:fs`, `node:fs/promises`).
 *   - Scoped Outbound Network policy (`fetch`, mock routes, Service Bindings).
 *   - Scoped Transactional Bindings (`env.KV`, `env.QUEUE`, `env.CACHE`, `env.SERVICES`).
 *   - Scoped `process` proxy and structured `console` capture.
 */
const SENSITIVE_ENV_EXACT = new Set([
  'EDGE_TEST_TOKEN',
  'EDGE_TEST_REMOTE',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
]);

const SENSITIVE_ENV_REGEX = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|AUTH_CODE|CREDENTIAL)(?:$|_)/i;

const MINIMAL_SAFE_ENV_KEYS = new Set([
  'NODE_ENV',
  'PATH',
  'TZ',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'CI',
  'NO_COLOR',
  'FORCE_COLOR',
  'HOME',
  'TMPDIR',
]);

/**
 * Filter host environment variables before exposing them to sandboxed test realms
 * so daemon credentials and cloud secrets cannot be exfiltrated by untrusted tests.
 */
export function buildSandboxEnv(hostEnv = process.env, { policy = 'sanitize', userEnv = {} } = {}) {
  const out = {};
  if (policy === 'inherit') {
    for (const [k, v] of Object.entries(hostEnv || {})) {
      if (k === 'EDGE_TEST_TOKEN') continue;
      if (v !== undefined) out[k] = v;
    }
  } else if (policy === 'minimal') {
    for (const k of MINIMAL_SAFE_ENV_KEYS) {
      if (hostEnv && hostEnv[k] !== undefined) out[k] = hostEnv[k];
    }
  } else {
    // Default 'sanitize': preserve standard runtime env while stripping secrets & tokens
    for (const [k, v] of Object.entries(hostEnv || {})) {
      if (v === undefined) continue;
      if (SENSITIVE_ENV_EXACT.has(k) || SENSITIVE_ENV_REGEX.test(k)) continue;
      out[k] = v;
    }
  }
  if (!out.NODE_ENV) out.NODE_ENV = 'test';
  // Explicitly granted capability bindings always apply
  if (userEnv && typeof userEnv === 'object') {
    for (const [k, v] of Object.entries(userEnv)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        out[k] = String(v);
      }
    }
  }
  return out;
}

export function createIsolatedRealm(options = {}) {
  const bootStartNs = process.hrtime.bigint();

  const clock = new EdgeClock({ frozenClock: Boolean(options.frozenClock) });
  const ioContext = new IoContext({
    clock,
    onActivity: options.onActivity || null,
    jitterMs: options.flakeJitterMs || 0,
    jitterSeed: options.flakeSeed || 1,
  });
  const vfs = new EdgeVFS({
    mode: options.fsMode || 'cow',
    cwd: options.cwd || options.rootDir || process.cwd(),
    allowedRoots: options.fsAllowedRoots || [options.rootDir || process.cwd()],
  });
  const network = new EdgeNetwork({
    policy: options.network || 'deny',
    allowHosts: options.allowHosts || ['localhost', '127.0.0.1', '::1'],
    baseUrl: options.baseUrl || 'http://localhost:3000',
    cassetteDir: options.cassetteDir || null,
    cassetteKey: options.cassetteKey || options.name || 'default',
    ioContext,
    clock,
  });
  const bindings = createBindings({
    clock,
    network,
    userEnv: options.env || {},
  });
  const consoleCapture = createConsoleCapture({ enabled: options.captureConsole !== false });
  const processShim = createProcessShim({
    vfs,
    baseEnv: buildSandboxEnv(process.env, {
      policy: options.envPolicy || 'sanitize',
      userEnv: options.env || {},
    }),
    onWrite: (stream, text) => consoleCapture.appendRaw(stream, text),
  });

  // Performance proxy bound to EdgeClock (preserves markResourceTiming, nodeTiming, etc.)
  const scopedPerformance = new Proxy(performance, {
    get(target, prop, receiver) {
      if (prop === 'now') return () => clock.perfNow();
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  // Create fresh V8 context with its own brand-new JS intrinsics
  const sandbox = {
    // Tracked async & timing capabilities
    setTimeout: ioContext.setTimeout,
    clearTimeout: ioContext.clearTimeout,
    setInterval: ioContext.setInterval,
    clearInterval: ioContext.clearInterval,
    setImmediate: ioContext.setImmediate,
    clearImmediate: ioContext.clearImmediate,
    queueMicrotask: (fn) => queueMicrotask(() => {
      if (!ioContext.disposed) fn();
    }),

    // Virtual / frozen clock Date & performance
    Date: clock.createDateConstructor(),
    performance: scopedPerformance,

    // Scoped process, console, fetch
    process: processShim,
    console: consoleCapture.console,
    fetch: network.fetch,

    // Standard Web / WinterCG / Node runtime globals
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    TextEncoderStream: globalThis.TextEncoderStream,
    TextDecoderStream: globalThis.TextDecoderStream,
    CompressionStream: globalThis.CompressionStream,
    DecompressionStream: globalThis.DecompressionStream,
    AbortController,
    AbortSignal,
    Headers,
    Request,
    Response,
    ReadableStream,
    ReadableStreamDefaultController: globalThis.ReadableStreamDefaultController,
    ReadableStreamDefaultReader: globalThis.ReadableStreamDefaultReader,
    ReadableStreamBYOBReader: globalThis.ReadableStreamBYOBReader,
    ReadableStreamBYOBRequest: globalThis.ReadableStreamBYOBRequest,
    ReadableByteStreamController: globalThis.ReadableByteStreamController,
    WritableStream,
    WritableStreamDefaultWriter: globalThis.WritableStreamDefaultWriter,
    WritableStreamDefaultController: globalThis.WritableStreamDefaultController,
    TransformStream,
    TransformStreamDefaultController: globalThis.TransformStreamDefaultController,
    ByteLengthQueuingStrategy,
    CountQueuingStrategy,
    Blob,
    File: globalThis.File,
    FormData: globalThis.FormData,
    Event,
    EventTarget,
    CustomEvent: globalThis.CustomEvent,
    MessageEvent: globalThis.MessageEvent,
    CloseEvent: globalThis.CloseEvent,
    WebSocket: globalThis.WebSocket,
    MessageChannel,
    MessagePort,
    BroadcastChannel: globalThis.BroadcastChannel,
    DOMException,
    structuredClone,
    atob,
    btoa,
    crypto: globalThis.crypto,
    Crypto: globalThis.Crypto,
    SubtleCrypto: globalThis.SubtleCrypto,
    CryptoKey: globalThis.CryptoKey,
    WebAssembly,
    caches: { default: bindings.cache },
  };

  // Optional per-realm DOM environment (happy-dom or jsdom from host repo's node_modules)
  let domEnv = null;
  const envKind = options.environment || 'node';
  if (envKind === 'dom' || envKind === 'happy-dom' || envKind === 'jsdom') {
    domEnv = createDomEnvironment({
      environment: envKind,
      rootDir: options.rootDir || options.cwd || process.cwd(),
      url: options.baseUrl || 'http://localhost:3000/',
      network,
      ioContext,
      clock,
      domPool: options.domPool || null,
    });
    domEnv.attachToSandbox(sandbox);
  }

  const context = vm.createContext(sandbox, {
    name: options.name || 'edge-test-realm',
    codeGeneration: {
      strings: true,
      wasm: true,
    },
  });

  // Self-references matching Node/Web globals inside the realm
  context.global = context;
  context.globalThis = context;
  context.self = context;

  // Ensure window.fetch delegates through context.fetch so both t.fetch.* AND vi.stubGlobal('fetch', ...) work
  if (domEnv?.window) {
    try {
      Object.defineProperty(domEnv.window, 'fetch', {
        value: (...args) => context.fetch(...args),
        writable: true,
        configurable: true,
        enumerable: true,
      });
    } catch {
      // ignore if non-configurable
    }
  }

  const bootTimeUs = Number(process.hrtime.bigint() - bootStartNs) / 1000;

  return {
    context,
    clock,
    ioContext,
    vfs,
    network,
    bindings,
    processShim,
    consoleCapture,
    domEnv,
    bootTimeUs,

    snapshotStorage() {
      return {
        vfs: vfs.snapshot(),
        bindings: bindings.snapshot(),
        network: network.snapshot(),
        dom: domEnv ? domEnv.snapshot() : null,
        env: { ...processShim.env },
      };
    },

    restoreStorage(snap) {
      vfs.restore(snap.vfs);
      bindings.restore(snap.bindings);
      network.restore(snap.network);
      if (domEnv && snap.dom) {
        domEnv.restore(snap.dom);
      }
      // Restore process.env keys cleanly without replacing object reference
      for (const k of Object.keys(processShim.env)) {
        if (!(k in snap.env)) delete processShim.env[k];
      }
      Object.assign(processShim.env, snap.env);
    },

    dispose() {
      clock.uninstall();
      const leaked = ioContext.dispose();
      if (domEnv) domEnv.dispose();
      return leaked;
    },
  };
}
