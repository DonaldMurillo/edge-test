import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';

const V8_VERSION_TAG = v8.cachedDataVersionTag().toString(16);

/**
 * Two-tier V8 Bytecode Cache (L1 in-memory LRU + L2 persistent disk cache),
 * modeled after Cloudflare Workers' edge bytecode cache.
 *
 * Keys incorporate:
 *   - V8 cachedDataVersionTag (automatically invalidates on Node/V8 upgrade)
 *   - Module kind ('esm' | 'cjs')
 *   - SHA-256 content hash of transformed source
 */
export class BytecodeCache {
  constructor(options = {}) {
    this.enabled = options.enabled !== false;
    this.diskEnabled = Boolean(options.diskEnabled && options.cacheDir);
    this.cacheDir = options.cacheDir || null;
    this.maxEntries = options.maxEntries || 512;

    /** @type {Map<string, Uint8Array>} */
    this.memory = new Map();

    this.stats = {
      l1Hits: 0,
      l2Hits: 0,
      misses: 0,
      writes: 0,
      rejected: 0,
      bytesServed: 0,
      bytesStored: 0,
    };

    if (this.enabled && this.diskEnabled && this.cacheDir) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  makeKey(format, contentHash) {
    return `${V8_VERSION_TAG}_${format}_${contentHash}`;
  }

  get(format, contentHash) {
    if (!this.enabled) return null;
    const key = this.makeKey(format, contentHash);

    // L1 memory lookup (refresh LRU order)
    if (this.memory.has(key)) {
      const buf = this.memory.get(key);
      this.memory.delete(key);
      this.memory.set(key, buf);
      this.stats.l1Hits += 1;
      this.stats.bytesServed += buf.byteLength;
      return buf;
    }

    // L2 disk lookup
    if (this.diskEnabled && this.cacheDir) {
      const file = path.join(this.cacheDir, `${key}.v8c`);
      try {
        if (fs.existsSync(file)) {
          const buf = fs.readFileSync(file);
          if (buf.byteLength > 0) {
            this.#putMemory(key, buf);
            this.stats.l2Hits += 1;
            this.stats.bytesServed += buf.byteLength;
            return buf;
          }
        }
      } catch {
        // Ignore corrupted or concurrently removed cache files
      }
    }

    this.stats.misses += 1;
    return null;
  }

  set(format, contentHash, cachedData, { persistDisk = true } = {}) {
    if (!this.enabled || !cachedData || cachedData.byteLength === 0) return;
    const key = this.makeKey(format, contentHash);
    const buf = Buffer.isBuffer(cachedData) ? cachedData : Buffer.from(cachedData);
    this.#putMemory(key, buf);
    this.stats.writes += 1;
    this.stats.bytesStored += buf.byteLength;

    if (persistDisk && this.diskEnabled && this.cacheDir) {
      const file = path.join(this.cacheDir, `${key}.v8c`);
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      try {
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file);
      } catch {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  recordRejected() {
    this.stats.rejected += 1;
  }

  getStats() {
    const hits = this.stats.l1Hits + this.stats.l2Hits;
    const lookups = hits + this.stats.misses;
    return {
      ...this.stats,
      entries: this.memory.size,
      hitRate: lookups > 0 ? hits / lookups : 0,
    };
  }

  #putMemory(key, buf) {
    if (this.memory.has(key)) {
      this.memory.delete(key);
    } else if (this.memory.size >= this.maxEntries) {
      const oldest = this.memory.keys().next().value;
      this.memory.delete(oldest);
    }
    this.memory.set(key, buf);
  }
}
