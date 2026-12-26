import util from 'node:util';
import { ERROR_CODES } from '../protocol.mjs';

const nativeFetch = globalThis.fetch.bind(globalThis);

/**
 * Cloudflare-style Outbound Network Capability Controller & Service Bindings.
 *
 * Mirrors Cloudflare Dynamic Workers' `globalOutbound: null` default:
 *   - By default (`policy: 'deny'`), all outbound fetch calls fail immediately
 *     with ERR_EDGE_NETWORK_BLOCKED unless matched by an explicit mock route or
 *     in-process Service Binding.
 *   - Supports `'allowlist'` (e.g. localhost only) and `'allow'`.
 *   - Supports Cloudflare Service Bindings (`https://<service>.internal/...` or
 *     `env.SERVICES.get(name).fetch(req)`) for zero-socket Worker-to-Worker RPC.
 */
export class EdgeNetwork {
  constructor({ policy = 'deny', allowHosts = ['localhost', '127.0.0.1', '::1'], ioContext = null, clock = null } = {}) {
    this.policy = policy;
    this.allowHosts = new Set(allowHosts.map((h) => h.toLowerCase()));
    this.ioContext = ioContext;
    this.clock = clock;

    /** @type {Array<{ matcher: string | RegExp | Function, method: string | null, handler: Function, once: boolean }>} */
    this.mocks = [];
    /** @type {Map<string, { fetch?: Function, [key: string]: any }>} */
    this.services = new Map();
    /** @type {Array<{ url: string, method: string, status: number | null, route: string }>} */
    this.history = [];
  }

  mock(matcher, handlerOrResponse, options = {}) {
    const method = options.method ? options.method.toUpperCase() : null;
    const once = Boolean(options.once);
    const handler =
      typeof handlerOrResponse === 'function'
        ? handlerOrResponse
        : () => toResponse(handlerOrResponse);

    this.mocks.push({ matcher, method, handler, once });
    return this;
  }

  mockOnce(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, once: true });
  }

  clearMocks() {
    this.mocks = [];
  }

  /**
   * Register an in-process Cloudflare-style Service Binding.
   * Callable via `network.getService(name).fetch(req)` OR `fetch('https://<name>.internal/...')`.
   */
  registerService(name, serviceImpl) {
    const normalized = name.toLowerCase();
    const binding =
      typeof serviceImpl === 'function'
        ? { fetch: serviceImpl }
        : serviceImpl;
    this.services.set(normalized, binding);
    return binding;
  }

  getService(name) {
    const svc = this.services.get(name.toLowerCase());
    if (!svc) {
      throw new Error(`Service binding "${name}" is not registered in this isolate context.`);
    }
    return svc;
  }

  snapshot() {
    return {
      mocks: this.mocks.slice(),
      services: new Map(this.services),
      historyLen: this.history.length,
    };
  }

  restore(snap) {
    this.mocks = snap.mocks.slice();
    this.services = new Map(snap.services);
    this.history.length = snap.historyLen;
  }

  checkHostAllowed(urlString) {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      return false;
    }
    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    if (this.policy === 'allow') return true;
    if (this.policy === 'allowlist') return this.allowHosts.has(host) || this.allowHosts.has(rawHost);
    return false;
  }

  fetch = async (input, init = undefined) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = request.url;
    const method = request.method.toUpperCase();

    // 1. Check Service Bindings (*.internal)
    try {
      const parsed = new URL(url);
      if (parsed.hostname.endsWith('.internal')) {
        const svcName = parsed.hostname.slice(0, -'.internal'.length).toLowerCase();
        if (this.services.has(svcName)) {
          const svc = this.services.get(svcName);
          const resp = toResponse(await svc.fetch(request));
          if (this.clock) this.clock.advanceFrozenNow();
          this.history.push({ url, method, status: resp.status, route: `service:${svcName}` });
          return resp;
        }
      }
    } catch {
      // Fall through
    }

    // 2. Check registered declarative mock interceptors (LIFO so more recent mocks override)
    for (let i = this.mocks.length - 1; i >= 0; i -= 1) {
      const entry = this.mocks[i];
      if (entry.method && entry.method !== method) continue;
      if (matchesUrl(entry.matcher, url, request)) {
        if (entry.once) this.mocks.splice(i, 1);
        const resp = toResponse(await entry.handler(request));
        if (this.clock) this.clock.advanceFrozenNow();
        this.history.push({ url, method, status: resp.status, route: 'mock' });
        return resp;
      }
    }

    // 3. Enforce capability policy before touching real network
    if (!this.checkHostAllowed(url)) {
      this.history.push({ url, method, status: null, route: 'blocked' });
      const err = new Error(
        `${ERROR_CODES.NETWORK_BLOCKED}: Outbound fetch to "${url}" denied by isolate network policy ("${this.policy}"). ` +
          `Register a mock via t.fetch.mock(), add a Service Binding, or enable --network=allow.`
      );
      err.code = ERROR_CODES.NETWORK_BLOCKED;
      throw err;
    }

    // 4. Allowed live fetch (wired to IoContext AbortController so it aborts on teardown)
    let fetchInit = init;
    if (this.ioContext && !request.signal?.aborted) {
      const ac = this.ioContext.createAbortController();
      const signal = request.signal ? AbortSignal.any([request.signal, ac.signal]) : ac.signal;
      fetchInit = { ...(init || {}), signal };
    }
    const resp = await nativeFetch(request, fetchInit);
    if (this.clock) this.clock.advanceFrozenNow();
    this.history.push({ url, method, status: resp.status, route: 'live' });
    return resp;
  };
}

function matchesUrl(matcher, url, request) {
  if (typeof matcher === 'string') {
    return url === matcher || url.startsWith(matcher);
  }
  if (util.types.isRegExp(matcher)) {
    return matcher.test(url);
  }
  if (typeof matcher === 'function') {
    return Boolean(matcher(url, request));
  }
  return false;
}

function toResponse(value) {
  if (value instanceof Response) return value;
  if (value && typeof value === 'object' && ('body' in value || 'json' in value || 'status' in value)) {
    const status = value.status ?? 200;
    const headers = new Headers(value.headers || {});
    if ('json' in value) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      return new Response(JSON.stringify(value.json), { status, headers });
    }
    return new Response(value.body ?? '', { status, headers });
  }
  if (typeof value === 'string') {
    return new Response(value, { status: 200 });
  }
  return new Response(JSON.stringify(value ?? null), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
