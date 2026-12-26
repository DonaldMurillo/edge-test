import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { ERROR_CODES } from '../protocol.mjs';

const nativeFetch = globalThis.fetch.bind(globalThis);

const SCRUBBED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
]);

/**
 * Cloudflare-style Outbound Network Capability Controller, Service Bindings,
 * Built-in MSW-style API Mocking, Fault Injection, Backend Mounting, & VCR Record/Replay.
 *
 * Mirrors Cloudflare Dynamic Workers' `globalOutbound: null` default:
 *   - By default (`policy: 'deny'`), all outbound fetch calls fail immediately
 *     with ERR_EDGE_NETWORK_BLOCKED unless matched by an explicit mock route,
 *     mounted backend handler, or in-process Service Binding.
 *   - Supports `'allowlist'`, `'allow'`, `'record'` (VCR record), and `'replay'` (VCR replay).
 *   - Resolves relative URLs (e.g. `fetch('/api/orders')`) against `baseUrl` (default `http://localhost:3000`)
 *     so React / frontend component integration tests work cleanly out of the box.
 *   - Supports per-test transactional `snapshot()` / `restore()` so mocks & call logs never leak between tests.
 */
export class EdgeNetwork {
  constructor({
    policy = 'deny',
    allowHosts = ['localhost', '127.0.0.1', '::1'],
    baseUrl = 'http://localhost:3000',
    cassetteDir = null,
    cassetteKey = null,
    ioContext = null,
    clock = null,
  } = {}) {
    this.policy = policy;
    this.allowHosts = new Set(allowHosts.map((h) => h.toLowerCase()));
    this.baseUrl = baseUrl || 'http://localhost:3000';
    this.cassetteDir = cassetteDir || null;
    this.cassetteKey = cassetteKey || 'default';
    this.ioContext = ioContext;
    this.clock = clock;

    /** @type {Array<{ matcher: any, method: string | null, handler: Function, once: boolean, richCtx: boolean, delayMs: number }>} */
    this.mocks = [];
    /** @type {Array<{ prefix: string, handler: Function }>} */
    this.mounts = [];
    /** @type {Map<string, { fetch?: Function, [key: string]: any }>} */
    this.services = new Map();
    /** @type {Array<{ url: string, method: string, status: number | null, route: string }>} */
    this.history = [];
    /** @type {Array<{ url: string, pathname: string, method: string, headers: Record<string, string>, body: any, rawBody: string | null, status: number | null, route: string, durationMs: number }>} */
    this.calls = [];

    this._cassette = null;
    this._cassetteLoaded = false;
  }

  /**
   * Register a declarative fetch mock (backwards-compatible: handler receives `(request, ctx)`).
   */
  mock(matcher, handlerOrResponse, options = {}) {
    const method = options.method ? options.method.toUpperCase() : null;
    const once = Boolean(options.once);
    const delayMs = Number(options.delayMs) > 0 ? Number(options.delayMs) : 0;
    const richCtx = Boolean(options._richCtx);
    const handler =
      typeof handlerOrResponse === 'function'
        ? handlerOrResponse
        : () => toResponse(handlerOrResponse);

    this.mocks.push({ matcher, method, handler, once, richCtx, delayMs });
    return this;
  }

  mockOnce(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, once: true });
  }

  /**
   * MSW-style HTTP verb shorthands supporting `:param` & `*` path patterns.
   * Handler receives `(ctx)` with `{ params, query, pathname, url, method, headers, json(), text(), request }`.
   */
  get(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, method: 'GET', _richCtx: true });
  }

  post(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, method: 'POST', _richCtx: true });
  }

  put(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, method: 'PUT', _richCtx: true });
  }

  patch(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, method: 'PATCH', _richCtx: true });
  }

  delete(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, method: 'DELETE', _richCtx: true });
  }

  all(matcher, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, { ...options, method: null, _richCtx: true });
  }

  /**
   * Fault injection helper: fail the next matching request once with an HTTP error status (default 503)
   * or a simulated network failure (`'network'` or an `Error` instance).
   */
  failOnce(matcher, statusOrError = 503, options = {}) {
    if (statusOrError === 'network' || statusOrError instanceof Error) {
      const err =
        statusOrError instanceof Error
          ? statusOrError
          : new TypeError('Failed to fetch (simulated network error)');
      return this.mock(
        matcher,
        () => {
          throw err;
        },
        { ...options, once: true }
      );
    }
    const status = Number(statusOrError) || 503;
    const payload =
      options.json !== undefined
        ? { status, json: options.json, headers: options.headers }
        : { status, json: { error: `Simulated HTTP ${status} fault` }, headers: options.headers };
    return this.mock(matcher, payload, { ...options, once: true });
  }

  /**
   * Latency simulation helper: waits `delayMs` via tracked `IoContext` timers (compatible with `t.clock` fake timers!)
   * before serving the mocked response.
   */
  delay(matcher, delayMs, handlerOrResponse, options = {}) {
    return this.mock(matcher, handlerOrResponse, {
      ...options,
      delayMs: Math.max(0, Number(delayMs) || 0),
      _richCtx: true,
    });
  }

  /**
   * Mount a real in-process backend fetch handler (e.g. Hono, Worker `app.fetch`, or custom router)
   * at a URL pathname prefix (e.g. `t.fetch.mount('/api', apiApp.fetch)`) for zero-socket full-stack tests.
   */
  mount(prefix, handlerOrApp) {
    const normalized = prefix.startsWith('/') ? prefix.replace(/\/+$/, '') || '/' : `/${prefix.replace(/\/+$/, '')}`;
    const handler =
      typeof handlerOrApp === 'function'
        ? handlerOrApp
        : handlerOrApp && typeof handlerOrApp.fetch === 'function'
          ? (req, ctx) => handlerOrApp.fetch(req, ctx)
          : null;
    if (!handler) {
      throw new TypeError(`t.fetch.mount("${prefix}") expects a fetch function or an app object with .fetch(request).`);
    }
    this.mounts.push({ prefix: normalized, handler });
    return this;
  }

  clearMocks() {
    this.mocks = [];
    this.mounts = [];
  }

  reset() {
    this.mocks = [];
    this.mounts = [];
    this.history.length = 0;
    this.calls.length = 0;
  }

  /**
   * Inspect recorded calls matching an optional URL/path matcher and HTTP method.
   */
  callsFor(matcher = null, method = null) {
    const upperMethod = method ? method.toUpperCase() : null;
    return this.calls.filter((c) => {
      if (upperMethod && c.method !== upperMethod) return false;
      if (!matcher) return true;
      return Boolean(matchRoute(matcher, c.url, c.pathname, null).matched);
    });
  }

  lastCall(matcher = null, method = null) {
    const list = this.callsFor(matcher, method);
    return list.length > 0 ? list[list.length - 1] : null;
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
      mounts: this.mounts.slice(),
      services: new Map(this.services),
      historyLen: this.history.length,
      callsLen: this.calls.length,
    };
  }

  restore(snap) {
    this.mocks = snap.mocks.slice();
    this.mounts = (snap.mounts || []).slice();
    this.services = new Map(snap.services);
    this.history.length = snap.historyLen;
    this.calls.length = snap.callsLen ?? 0;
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
    if (this.policy === 'allow' || this.policy === 'record') return true;
    if (this.policy === 'allowlist') return this.allowHosts.has(host) || this.allowHosts.has(rawHost);
    return false;
  }

  #cassetteFilePath() {
    if (!this.cassetteDir) return null;
    const safeName = String(this.cassetteKey || 'default')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 120);
    return path.join(this.cassetteDir, `${safeName || 'default'}.cassette.json`);
  }

  #loadCassette() {
    if (this._cassetteLoaded) return this._cassette;
    this._cassetteLoaded = true;
    const file = this.#cassetteFilePath();
    if (!file || !fs.existsSync(file)) {
      this._cassette = { version: 1, entries: {} };
      return this._cassette;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      this._cassette = parsed && typeof parsed.entries === 'object' ? parsed : { version: 1, entries: {} };
    } catch {
      this._cassette = { version: 1, entries: {} };
    }
    return this._cassette;
  }

  #saveCassette() {
    const file = this.#cassetteFilePath();
    if (!file || !this._cassette) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this._cassette, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      // ignore cassette write failure in read-only dirs
    }
  }

  #sleepTracked(ms) {
    if (!ms || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      if (this.ioContext && typeof this.ioContext.setTimeout === 'function') {
        this.ioContext.setTimeout(resolve, ms);
      } else {
        setTimeout(resolve, ms);
      }
    });
  }

  #resolveInputUrl(input) {
    if (input instanceof URL) return input.href;
    if (typeof input === 'string') {
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)) return input;
      return new URL(input, this.baseUrl).href;
    }
    return null;
  }

  fetch = async (input, init = undefined) => {
    const t0 = performance.now();
    let request;
    if (input instanceof Request) {
      request = init !== undefined ? new Request(input, init) : input;
    } else {
      const resolvedUrl = this.#resolveInputUrl(input) ?? String(input);
      request = new Request(resolvedUrl, init);
    }

    const url = request.url;
    const parsedUrl = safeParseUrl(url);
    const pathname = parsedUrl ? parsedUrl.pathname : url;
    const method = request.method.toUpperCase();

    // Capture request body non-destructively for call assertions & rich ctx helpers
    let rawBody = null;
    let parsedBody = undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        rawBody = await request.clone().text();
        if (rawBody.length > 0) {
          const ct = (request.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('json') || rawBody.trim().startsWith('{') || rawBody.trim().startsWith('[')) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              parsedBody = rawBody;
            }
          } else {
            parsedBody = rawBody;
          }
        }
      } catch {
        rawBody = null;
      }
    }

    const reqHeaders = {};
    for (const [k, v] of request.headers.entries()) {
      reqHeaders[k.toLowerCase()] = v;
    }

    const recordCall = (status, route) => {
      const durationMs = Number((performance.now() - t0).toFixed(2));
      this.history.push({ url, method, status, route });
      this.calls.push({
        url,
        pathname,
        method,
        headers: reqHeaders,
        body: parsedBody,
        rawBody,
        status,
        route,
        durationMs,
      });
    };

    const makeCtx = (params = {}) => {
      const query = {};
      if (parsedUrl) {
        for (const [k, v] of parsedUrl.searchParams.entries()) {
          if (k in query) {
            query[k] = Array.isArray(query[k]) ? [...query[k], v] : [query[k], v];
          } else {
            query[k] = v;
          }
        }
      }
      return {
        request,
        req: request,
        url,
        pathname,
        method,
        params,
        query,
        headers: request.headers,
        text: async () => (rawBody !== null ? rawBody : request.clone().text()),
        json: async () => (parsedBody !== undefined && typeof parsedBody === 'object' ? parsedBody : JSON.parse(rawBody || 'null')),
      };
    };

    // 1. Check Service Bindings (*.internal)
    if (parsedUrl && parsedUrl.hostname.endsWith('.internal')) {
      const svcName = parsedUrl.hostname.slice(0, -'.internal'.length).toLowerCase();
      if (this.services.has(svcName)) {
        const svc = this.services.get(svcName);
        const resp = toResponse(await svc.fetch(request, makeCtx()));
        if (this.clock) this.clock.advanceFrozenNow();
        recordCall(resp.status, `service:${svcName}`);
        return resp;
      }
    }

    // 2. Check registered declarative mock interceptors (LIFO so more recent mocks override)
    for (let i = this.mocks.length - 1; i >= 0; i -= 1) {
      const entry = this.mocks[i];
      if (entry.method && entry.method !== method) continue;
      const match = matchRoute(entry.matcher, url, pathname, request, parsedUrl);
      if (match.matched) {
        if (entry.once) this.mocks.splice(i, 1);
        if (entry.delayMs > 0) {
          await this.#sleepTracked(entry.delayMs);
        }
        const ctx = makeCtx(match.params);
        try {
          const rawVal = entry.richCtx ? await entry.handler(ctx) : await entry.handler(request, ctx);
          const resp = toResponse(rawVal);
          if (this.clock) this.clock.advanceFrozenNow();
          recordCall(resp.status, 'mock');
          return resp;
        } catch (err) {
          recordCall(null, 'mock:error');
          throw err;
        }
      }
    }

    // 3. Check mounted in-process backend handlers (LIFO, longest-prefix / exact segment match)
    for (let i = this.mounts.length - 1; i >= 0; i -= 1) {
      const m = this.mounts[i];
      if (
        m.prefix === '/' ||
        pathname === m.prefix ||
        pathname.startsWith(m.prefix + '/')
      ) {
        const resp = toResponse(await m.handler(request, makeCtx()));
        if (this.clock) this.clock.advanceFrozenNow();
        recordCall(resp.status, `mount:${m.prefix}`);
        return resp;
      }
    }

    // 4. Deterministic VCR Record / Replay mode
    if (this.policy === 'replay' || this.policy === 'record') {
      const vcrKey = buildCassetteEntryKey(method, parsedUrl || url);
      const cassette = this.#loadCassette();
      if (Object.prototype.hasOwnProperty.call(cassette.entries, vcrKey)) {
        const rec = cassette.entries[vcrKey];
        const resp = new Response(rec.body ?? '', {
          status: rec.status ?? 200,
          headers: rec.headers || {},
        });
        if (this.clock) this.clock.advanceFrozenNow();
        recordCall(resp.status, 'vcr:replay');
        return resp;
      }
      if (this.policy === 'replay') {
        recordCall(null, 'vcr:miss');
        const err = new Error(
          `${ERROR_CODES.NETWORK_BLOCKED}: VCR cassette miss for "${vcrKey}" in replay mode. ` +
            `Re-run with --network=record to capture this interaction.`
        );
        err.code = ERROR_CODES.NETWORK_BLOCKED;
        throw err;
      }
      // policy === 'record': perform live fetch, scrub sensitive headers, persist cassette
      const liveResp = await this.#performLiveFetch(request, init);
      const bodyText = await liveResp.clone().text();
      const scrubbedHeaders = {};
      for (const [k, v] of liveResp.headers.entries()) {
        if (!SCRUBBED_HEADERS.has(k.toLowerCase())) {
          scrubbedHeaders[k.toLowerCase()] = v;
        }
      }
      cassette.entries[vcrKey] = {
        method,
        url: scrubUrlSecrets(url),
        status: liveResp.status,
        headers: scrubbedHeaders,
        body: bodyText,
        recordedAt: new Date().toISOString(),
      };
      this.#saveCassette();
      if (this.clock) this.clock.advanceFrozenNow();
      recordCall(liveResp.status, 'vcr:record');
      return liveResp;
    }

    // 5. Enforce capability policy before touching real network
    if (!this.checkHostAllowed(url)) {
      recordCall(null, 'blocked');
      const err = new Error(
        `${ERROR_CODES.NETWORK_BLOCKED}: Outbound fetch to "${url}" denied by isolate network policy ("${this.policy}"). ` +
          `Register a mock via t.fetch.get()/mock(), mount a backend via t.fetch.mount(), add a Service Binding, or enable --network=allow.`
      );
      err.code = ERROR_CODES.NETWORK_BLOCKED;
      throw err;
    }

    // 6. Allowed live fetch (wired to IoContext AbortController so it aborts on teardown)
    const resp = await this.#performLiveFetch(request, init);
    if (this.clock) this.clock.advanceFrozenNow();
    recordCall(resp.status, 'live');
    return resp;
  };

  async #performLiveFetch(request, init) {
    let fetchInit = init;
    if (this.ioContext && !request.signal?.aborted) {
      const ac = this.ioContext.createAbortController();
      const signal = request.signal ? AbortSignal.any([request.signal, ac.signal]) : ac.signal;
      fetchInit = { ...(init || {}), signal };
    }
    return nativeFetch(request, fetchInit);
  }
}

function safeParseUrl(urlString) {
  try {
    return new URL(urlString);
  } catch {
    return null;
  }
}

function buildCassetteEntryKey(method, parsedOrUrl) {
  if (parsedOrUrl instanceof URL) {
    const params = Array.from(parsedOrUrl.searchParams.entries())
      .filter(([k]) => !/(?:token|key|secret|password|auth)/i.test(k))
      .sort(([a], [b]) => a.localeCompare(b));
    const qs = params.length > 0 ? '?' + params.map(([k, v]) => `${k}=${v}`).join('&') : '';
    return `${method} ${parsedOrUrl.origin}${parsedOrUrl.pathname}${qs}`;
  }
  return `${method} ${String(parsedOrUrl)}`;
}

function scrubUrlSecrets(urlString) {
  const parsed = safeParseUrl(urlString);
  if (!parsed) return urlString;
  for (const key of Array.from(parsed.searchParams.keys())) {
    if (/(?:token|key|secret|password|auth)/i.test(key)) {
      parsed.searchParams.set(key, '[REDACTED]');
    }
  }
  return parsed.href;
}

function matchPathPattern(pattern, pathname) {
  // Exact match fast path
  if (!pattern.includes(':') && !pattern.includes('*')) {
    if (pathname === pattern) return { matched: true, params: {} };
    return { matched: false, params: {} };
  }

  const paramNames = [];
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    })
    .replace(/\*/g, '(.*)');
  const re = new RegExp(`^${escaped}$`);
  const m = pathname.match(re);
  if (!m) return { matched: false, params: {} };
  const params = {};
  for (let i = 0; i < paramNames.length; i += 1) {
    params[paramNames[i]] = decodeURIComponent(m[i + 1]);
  }
  return { matched: true, params };
}

function matchRoute(matcher, url, pathname, request, parsedUrl = null) {
  if (typeof matcher === 'string') {
    if (matcher.startsWith('/')) {
      // Check query-bearing relative matcher against pathname + search
      if (matcher.includes('?')) {
        const fullRel = parsedUrl ? `${parsedUrl.pathname}${parsedUrl.search}` : pathname;
        return { matched: fullRel === matcher || fullRel.startsWith(matcher), params: {} };
      }
      const pathRes = matchPathPattern(matcher, pathname);
      if (pathRes.matched) return pathRes;
      return { matched: false, params: {} };
    }
    if (matcher.includes(':') || matcher.includes('*')) {
      const mUrl = safeParseUrl(matcher);
      if (mUrl && parsedUrl && mUrl.origin === parsedUrl.origin) {
        return matchPathPattern(mUrl.pathname, pathname);
      }
    }
    return { matched: url === matcher || url.startsWith(matcher), params: {} };
  }
  if (util.types.isRegExp(matcher)) {
    return { matched: matcher.test(url) || matcher.test(pathname), params: {} };
  }
  if (typeof matcher === 'function') {
    return { matched: Boolean(matcher(url, request)), params: {} };
  }
  return { matched: false, params: {} };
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
