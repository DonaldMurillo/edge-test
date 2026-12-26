/**
 * Cloudflare Workers-style Transactional Capability Bindings (`env`):
 *   - EdgeKVNamespace (get, put, delete, list, TTL, metadata)
 *   - EdgeQueue (send, sendBatch, drain, messages)
 *   - EdgeCache (Web Cache API: match, put, delete)
 *   - Unified snapshot()/restore() so isolated per-test storage rolls back cleanly.
 */

export class EdgeKVNamespace {
  constructor(clock = null) {
    this.clock = clock;
    /** @type {Map<string, { value: Buffer, metadata: any, expiresAt: number | null }>} */
    this.store = new Map();
  }

  #now() {
    return this.clock ? this.clock.now() : Date.now();
  }

  #getEntry(key) {
    const entry = this.store.get(String(key));
    if (!entry) return null;
    if (entry.expiresAt !== null && this.#now() >= entry.expiresAt) {
      this.store.delete(String(key));
      return null;
    }
    return entry;
  }

  async get(key, options = 'text') {
    const type = typeof options === 'string' ? options : options?.type || 'text';
    const entry = this.#getEntry(key);
    if (!entry) return null;
    if (type === 'arrayBuffer') {
      return entry.value.buffer.slice(entry.value.byteOffset, entry.value.byteOffset + entry.value.byteLength);
    }
    if (type === 'json') {
      return JSON.parse(entry.value.toString('utf8'));
    }
    return entry.value.toString('utf8');
  }

  async getWithMetadata(key, options = 'text') {
    const entry = this.#getEntry(key);
    if (!entry) return { value: null, metadata: null };
    const value = await this.get(key, options);
    return { value, metadata: entry.metadata ? structuredClone(entry.metadata) : null };
  }

  async put(key, value, options = {}) {
    const buf = Buffer.isBuffer(value)
      ? Buffer.from(value)
      : value instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(value))
        : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');

    let expiresAt = null;
    if (typeof options.expiration === 'number') {
      expiresAt = options.expiration * 1000;
    } else if (typeof options.expirationTtl === 'number') {
      expiresAt = this.#now() + options.expirationTtl * 1000;
    }

    this.store.set(String(key), {
      value: buf,
      metadata: options.metadata !== undefined ? structuredClone(options.metadata) : null,
      expiresAt,
    });
  }

  async delete(key) {
    this.store.delete(String(key));
  }

  async list({ prefix = '', limit = 1000 } = {}) {
    const keys = [];
    for (const k of Array.from(this.store.keys()).sort()) {
      if (!k.startsWith(prefix)) continue;
      const entry = this.#getEntry(k);
      if (!entry) continue;
      keys.push({
        name: k,
        expiration: entry.expiresAt ? Math.floor(entry.expiresAt / 1000) : undefined,
        metadata: entry.metadata ? structuredClone(entry.metadata) : undefined,
      });
      if (keys.length >= limit) break;
    }
    return { keys, list_complete: true };
  }

  snapshot() {
    const copy = new Map();
    for (const [k, v] of this.store) {
      copy.set(k, {
        value: Buffer.from(v.value),
        metadata: v.metadata !== null ? structuredClone(v.metadata) : null,
        expiresAt: v.expiresAt,
      });
    }
    return copy;
  }

  restore(snap) {
    this.store = new Map();
    for (const [k, v] of snap) {
      this.store.set(k, {
        value: Buffer.from(v.value),
        metadata: v.metadata !== null ? structuredClone(v.metadata) : null,
        expiresAt: v.expiresAt,
      });
    }
  }
}

export class EdgeQueue {
  constructor() {
    this.messages = [];
    this._seq = 1;
  }

  async send(body, options = {}) {
    this.messages.push({
      id: `msg_${this._seq++}`,
      body: structuredClone(body),
      contentType: options.contentType || 'json',
      timestamp: Date.now(),
    });
  }

  async sendBatch(items) {
    for (const item of items) {
      await this.send(item.body, item);
    }
  }

  drain() {
    const out = this.messages.slice();
    this.messages = [];
    return out;
  }

  snapshot() {
    return { messages: structuredClone(this.messages), seq: this._seq };
  }

  restore(snap) {
    this.messages = structuredClone(snap.messages);
    this._seq = snap.seq;
  }
}

export class EdgeCache {
  constructor() {
    this.entries = new Map();
  }

  #key(req) {
    return req instanceof Request ? req.url : String(req);
  }

  async match(req) {
    const item = this.entries.get(this.#key(req));
    if (!item) return undefined;
    return new Response(Buffer.from(item.body), {
      status: item.status,
      headers: item.headers,
    });
  }

  async put(req, res) {
    const cloned = res.clone();
    const buf = Buffer.from(await cloned.arrayBuffer());
    this.entries.set(this.#key(req), {
      status: cloned.status,
      headers: Object.fromEntries(cloned.headers.entries()),
      body: buf,
    });
  }

  async delete(req) {
    return this.entries.delete(this.#key(req));
  }

  snapshot() {
    const copy = new Map();
    for (const [k, v] of this.entries) {
      copy.set(k, { status: v.status, headers: { ...v.headers }, body: Buffer.from(v.body) });
    }
    return copy;
  }

  restore(snap) {
    this.entries = new Map();
    for (const [k, v] of snap) {
      this.entries.set(k, { status: v.status, headers: { ...v.headers }, body: Buffer.from(v.body) });
    }
  }
}

export function createBindings({ clock = null, network = null, userEnv = {} } = {}) {
  const kv = new EdgeKVNamespace(clock);
  const queue = new EdgeQueue();
  const cache = new EdgeCache();

  const env = {
    ...structuredClone(userEnv),
    KV: kv,
    QUEUE: queue,
    CACHE: cache,
    SERVICES: {
      register: (name, impl) => network?.registerService(name, impl),
      get: (name) => network?.getService(name),
    },
  };

  return {
    env,
    kv,
    queue,
    cache,
    snapshot() {
      return {
        kv: kv.snapshot(),
        queue: queue.snapshot(),
        cache: cache.snapshot(),
      };
    },
    restore(snap) {
      kv.restore(snap.kv);
      queue.restore(snap.queue);
      cache.restore(snap.cache);
    },
  };
}
