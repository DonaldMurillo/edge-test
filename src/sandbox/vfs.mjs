import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES } from '../protocol.mjs';

/**
 * Copy-on-Write Overlay Virtual Filesystem (CoW VFS).
 *
 * Mirrors Cloudflare Workers' isolated transactional per-test storage:
 *   - 'cow' (default): Reads fall through to real disk (inside allowedRoots),
 *     while ALL writes, mkdirs, renames, unlinks go strictly to an in-memory
 *     overlay layer. Real disk is NEVER mutated and snapshot()/restore() rolls
 *     back state between tests in microseconds.
 *   - 'memory': Pure in-memory filesystem with zero disk visibility.
 *   - 'readonly': Reads allowed from allowedRoots; all writes throw ERR_EDGE_FS_DENIED.
 *   - 'passthrough': Delegates directly to real node:fs (still enforces allowedRoots).
 */
export class EdgeVFS {
  constructor(options = {}) {
    this.mode = options.mode || 'cow';
    this.cwd = path.resolve(options.cwd || process.cwd());
    this.allowedRoots = (options.allowedRoots || [this.cwd]).map((r) => path.resolve(r));
    this._realAllowedRoots = Array.from(
      new Set(
        this.allowedRoots.flatMap((r) => {
          try {
            return [r, fs.realpathSync(r)];
          } catch {
            return [r];
          }
        })
      )
    );

    /** @type {Map<string, { data: Buffer, mtimeMs: number, mode: number }>} */
    this.overlayFiles = new Map();
    /** @type {Set<string>} */
    this.overlayDirs = new Set([this.cwd, '/']);
    /** @type {Set<string>} */
    this.deletedPaths = new Set();
    /** @type {Set<string>} Linux OverlayFS-style opaque directories blocking host fallthrough */
    this.opaqueDirs = new Set();

    this.stats = {
      reads: 0,
      writes: 0,
      deletes: 0,
      denied: 0,
    };
  }

  /**
   * Seed an ephemeral remote CoW overlay (files & deletions) directly into memory
   * before test execution without mutating the underlying host filesystem.
   */
  applyOverlay(overlay) {
    if (!overlay || typeof overlay !== 'object') return;
    const now = Date.now();
    if (Array.isArray(overlay.deleted)) {
      for (const delPath of overlay.deleted) {
        const abs = this.resolvePath(delPath);
        this.overlayFiles.delete(abs);
        this.deletedPaths.add(abs);
      }
    }
    if (overlay.files && typeof overlay.files === 'object') {
      const entries = overlay.files instanceof Map ? overlay.files.entries() : Object.entries(overlay.files);
      for (const [filePath, content] of entries) {
        const abs = this.resolvePath(filePath);
        // Ensure parent directory chain exists in overlayDirs
        let dir = path.dirname(abs);
        while (dir && dir !== path.dirname(dir)) {
          if (this.overlayDirs.has(dir) || fs.existsSync(dir)) break;
          this.overlayDirs.add(dir);
          dir = path.dirname(dir);
        }
        this.#clearDeletedUpwards(abs);
        this.overlayDirs.delete(abs);
        const buf = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(String(content), 'utf8');
        this.overlayFiles.set(abs, { data: buf, mtimeMs: now, mode: 0o644 });
      }
    }
  }

  /**
   * Capture a deep transactional snapshot of the overlay state.
   */
  snapshot() {
    const files = new Map();
    for (const [k, v] of this.overlayFiles) {
      files.set(k, { data: Buffer.from(v.data), mtimeMs: v.mtimeMs, mode: v.mode });
    }
    return {
      cwd: this.cwd,
      files,
      dirs: new Set(this.overlayDirs),
      deleted: new Set(this.deletedPaths),
      opaque: new Set(this.opaqueDirs),
    };
  }

  /**
   * Roll back overlay state to a prior snapshot (instant isolation between tests).
   */
  restore(snap) {
    this.cwd = snap.cwd;
    this.overlayFiles = new Map();
    for (const [k, v] of snap.files) {
      this.overlayFiles.set(k, { data: Buffer.from(v.data), mtimeMs: v.mtimeMs, mode: v.mode });
    }
    this.overlayDirs = new Set(snap.dirs);
    this.deletedPaths = new Set(snap.deleted);
    this.opaqueDirs = new Set(snap.opaque || []);
  }

  /**
   * Inspect paths currently modified or created in the in-memory CoW overlay.
   */
  getOverlayState() {
    return {
      files: Array.from(this.overlayFiles.keys()).sort(),
      dirs: Array.from(this.overlayDirs).sort(),
      deleted: Array.from(this.deletedPaths).sort(),
    };
  }

  #isInsideRoots(candidate, roots) {
    return roots.some(
      (root) => candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
    );
  }

  #checkSymlinkEscape(resolved) {
    // Walk up to the nearest existing path on disk and verify its realpath stays inside allowedRoots.
    let probe = resolved;
    while (probe && probe !== path.dirname(probe)) {
      if (fs.existsSync(probe)) {
        try {
          const real = fs.realpathSync(probe);
          if (!this.#isInsideRoots(real, this._realAllowedRoots)) {
            this.stats.denied += 1;
            const err = new Error(
              `${ERROR_CODES.FS_DENIED}: Symlink escape denied ("${resolved}" resolves to "${real}" outside allowed sandbox roots)`
            );
            err.code = ERROR_CODES.FS_DENIED;
            throw err;
          }
        } catch (err) {
          if (err?.code === ERROR_CODES.FS_DENIED) throw err;
        }
        return;
      }
      probe = path.dirname(probe);
    }
  }

  resolvePath(inputPath) {
    let raw = inputPath;
    if (raw instanceof URL) {
      raw = fileURLToPath(raw);
    } else if (Buffer.isBuffer(raw)) {
      raw = raw.toString('utf8');
    } else if (typeof raw !== 'string') {
      throw new TypeError(`Invalid path argument: ${typeof raw}`);
    }
    const resolved = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(this.cwd, raw);

    if (this.mode !== 'memory') {
      if (!this.#isInsideRoots(resolved, this.allowedRoots)) {
        this.stats.denied += 1;
        const err = new Error(
          `${ERROR_CODES.FS_DENIED}: Access to "${resolved}" denied outside allowed sandbox roots [${this.allowedRoots.join(', ')}]`
        );
        err.code = ERROR_CODES.FS_DENIED;
        throw err;
      }
      // Block symlink traversal escaping out of allowedRoots on host fallthrough
      if (!this.overlayFiles.has(resolved)) {
        this.#checkSymlinkEscape(resolved);
      }
    }
    return resolved;
  }

  #isDeleted(absPath) {
    if (this.deletedPaths.has(absPath)) return true;
    let cur = path.dirname(absPath);
    while (cur && cur !== path.dirname(cur)) {
      if (this.deletedPaths.has(cur)) return true;
      cur = path.dirname(cur);
    }
    return false;
  }

  #isUnderOpaqueDir(absPath) {
    if (this.opaqueDirs.has(absPath)) return true;
    let cur = path.dirname(absPath);
    while (cur && cur !== path.dirname(cur)) {
      if (this.opaqueDirs.has(cur)) return true;
      cur = path.dirname(cur);
    }
    return false;
  }

  #clearDeletedUpwards(absPath) {
    this.deletedPaths.delete(absPath);
    let cur = path.dirname(absPath);
    while (cur && cur !== path.dirname(cur)) {
      this.deletedPaths.delete(cur);
      cur = path.dirname(cur);
    }
  }

  #canFallthroughToHost(absPath) {
    return (this.mode === 'cow' || this.mode === 'readonly') && !this.#isDeleted(absPath) && !this.#isUnderOpaqueDir(absPath);
  }

  #ensureWritable(absPath) {
    if (this.mode === 'readonly') {
      this.stats.denied += 1;
      const err = new Error(`${ERROR_CODES.FS_DENIED}: Filesystem is mounted read-only (attempted write to "${absPath}")`);
      err.code = ERROR_CODES.FS_DENIED;
      throw err;
    }
  }

  existsSync(p) {
    const abs = this.resolvePath(p);
    if (this.mode === 'passthrough') return fs.existsSync(abs);
    if (this.overlayFiles.has(abs) || this.overlayDirs.has(abs)) return true;
    if (this.#isDeleted(abs)) return false;
    if (this.#canFallthroughToHost(abs)) return fs.existsSync(abs);
    return false;
  }

  readFileSync(p, options) {
    this.stats.reads += 1;
    const abs = this.resolvePath(p);
    const encoding = typeof options === 'string' ? options : options?.encoding;

    if (this.mode === 'passthrough') {
      return fs.readFileSync(abs, options);
    }
    if (this.overlayFiles.has(abs)) {
      const buf = Buffer.from(this.overlayFiles.get(abs).data);
      return encoding ? buf.toString(encoding) : buf;
    }
    if (this.overlayDirs.has(abs)) {
      throw makeFsError('EISDIR', `illegal operation on a directory, read '${abs}'`, abs);
    }
    if (this.#canFallthroughToHost(abs) && fs.existsSync(abs)) {
      return fs.readFileSync(abs, options);
    }
    throw makeFsError('ENOENT', `no such file or directory, open '${abs}'`, abs);
  }

  writeFileSync(p, data, options) {
    this.stats.writes += 1;
    const abs = this.resolvePath(p);
    this.#ensureWritable(abs);

    if (this.mode === 'passthrough') {
      return fs.writeFileSync(abs, data, options);
    }

    const parent = path.dirname(abs);
    if (!this.existsSync(parent)) {
      throw makeFsError('ENOENT', `no such file or directory, open '${abs}'`, abs);
    }
    const encoding = typeof options === 'string' ? options : options?.encoding || 'utf8';
    const buf = Buffer.isBuffer(data)
      ? Buffer.from(data)
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(String(data), encoding);

    this.#clearDeletedUpwards(abs);
    this.overlayDirs.delete(abs);
    this.overlayFiles.set(abs, {
      data: buf,
      mtimeMs: Date.now(),
      mode: typeof options === 'object' && options?.mode ? options.mode : 0o644,
    });
  }

  appendFileSync(p, data, options) {
    const abs = this.resolvePath(p);
    this.#ensureWritable(abs);
    if (this.mode === 'passthrough') {
      return fs.appendFileSync(abs, data, options);
    }
    let existing = Buffer.alloc(0);
    if (this.existsSync(abs)) {
      existing = this.readFileSync(abs);
    }
    const encoding = typeof options === 'string' ? options : options?.encoding || 'utf8';
    const addition = Buffer.isBuffer(data) ? data : Buffer.from(String(data), encoding);
    this.writeFileSync(abs, Buffer.concat([existing, addition]), options);
  }

  mkdirSync(p, options) {
    this.stats.writes += 1;
    const abs = this.resolvePath(p);
    this.#ensureWritable(abs);
    const recursive = typeof options === 'object' && Boolean(options?.recursive);

    if (this.mode === 'passthrough') {
      return fs.mkdirSync(abs, options);
    }

    if (this.existsSync(abs)) {
      if (recursive) return undefined;
      throw makeFsError('EEXIST', `file already exists, mkdir '${abs}'`, abs);
    }

    const parent = path.dirname(abs);
    if (!this.existsSync(parent)) {
      if (!recursive) {
        throw makeFsError('ENOENT', `no such file or directory, mkdir '${abs}'`, abs);
      }
      this.mkdirSync(parent, { recursive: true });
    }

    const wasDeleted = this.#isDeleted(abs);
    this.#clearDeletedUpwards(abs);
    this.overlayDirs.add(abs);
    if (wasDeleted) {
      this.opaqueDirs.add(abs);
    }
    return recursive ? abs : undefined;
  }

  mkdtempSync(prefix) {
    const suffix = Math.random().toString(36).slice(2, 8);
    const target = `${prefix}${suffix}`;
    this.mkdirSync(target, { recursive: true });
    return this.resolvePath(target);
  }

  truncateSync(p, len = 0) {
    const abs = this.resolvePath(p);
    this.#ensureWritable(abs);
    if (this.mode === 'passthrough') {
      return fs.truncateSync(abs, len);
    }
    const existing = this.readFileSync(abs);
    const safeLen = Math.max(0, Number(len) || 0);
    const next =
      safeLen <= existing.byteLength
        ? existing.subarray(0, safeLen)
        : Buffer.concat([existing, Buffer.alloc(safeLen - existing.byteLength)]);
    this.writeFileSync(abs, next);
  }

  unlinkSync(p) {
    this.stats.deletes += 1;
    const abs = this.resolvePath(p);
    this.#ensureWritable(abs);
    if (this.mode === 'passthrough') {
      return fs.unlinkSync(abs);
    }
    if (!this.existsSync(abs)) {
      throw makeFsError('ENOENT', `no such file or directory, unlink '${abs}'`, abs);
    }
    if (this.statSync(abs).isDirectory()) {
      throw makeFsError('EISDIR', `illegal operation on a directory, unlink '${abs}'`, abs);
    }
    this.overlayFiles.delete(abs);
    this.deletedPaths.add(abs);
  }

  rmSync(p, options = {}) {
    this.stats.deletes += 1;
    const abs = this.resolvePath(p);
    this.#ensureWritable(abs);
    if (this.mode === 'passthrough') {
      return fs.rmSync(abs, options);
    }
    if (!this.existsSync(abs)) {
      if (options.force) return;
      throw makeFsError('ENOENT', `no such file or directory, rm '${abs}'`, abs);
    }
    const prefix = abs.endsWith(path.sep) ? abs : abs + path.sep;
    for (const k of Array.from(this.overlayFiles.keys())) {
      if (k === abs || k.startsWith(prefix)) this.overlayFiles.delete(k);
    }
    for (const d of Array.from(this.overlayDirs)) {
      if (d === abs || d.startsWith(prefix)) this.overlayDirs.delete(d);
    }
    this.deletedPaths.add(abs);
    this.opaqueDirs.add(abs);
  }

  renameSync(oldP, newP) {
    const oldAbs = this.resolvePath(oldP);
    const newAbs = this.resolvePath(newP);
    this.#ensureWritable(oldAbs);
    this.#ensureWritable(newAbs);
    if (this.mode === 'passthrough') {
      return fs.renameSync(oldAbs, newAbs);
    }
    if (!this.existsSync(oldAbs)) {
      throw makeFsError('ENOENT', `no such file or directory, rename '${oldAbs}' -> '${newAbs}'`, oldAbs);
    }
    const stat = this.statSync(oldAbs);
    if (stat.isDirectory()) {
      const entries = this.readdirSync(oldAbs);
      this.mkdirSync(newAbs, { recursive: true });
      for (const name of entries) {
        this.renameSync(path.join(oldAbs, name), path.join(newAbs, name));
      }
      this.rmSync(oldAbs, { recursive: true, force: true });
      return;
    }
    const data = this.readFileSync(oldAbs);
    this.writeFileSync(newAbs, data);
    this.unlinkSync(oldAbs);
  }

  copyFileSync(src, dest) {
    const data = this.readFileSync(src);
    this.writeFileSync(dest, data);
  }

  readdirSync(p, options) {
    this.stats.reads += 1;
    const abs = this.resolvePath(p);
    if (this.mode === 'passthrough') {
      return fs.readdirSync(abs, options);
    }
    if (!this.existsSync(abs)) {
      throw makeFsError('ENOENT', `no such file or directory, scandir '${abs}'`, abs);
    }
    const names = new Map(); // name -> isDir

    if (this.#canFallthroughToHost(abs) && fs.existsSync(abs)) {
      try {
        const hostEntries = fs.readdirSync(abs, { withFileTypes: true });
        for (const e of hostEntries) {
          const childAbs = path.join(abs, e.name);
          if (!this.#isDeleted(childAbs)) {
            names.set(e.name, e.isDirectory());
          }
        }
      } catch {
        // Not a directory on host (e.g., shadowed by overlay dir)
      }
    }

    const prefix = abs.endsWith(path.sep) ? abs : abs + path.sep;
    for (const filePath of this.overlayFiles.keys()) {
      if (path.dirname(filePath) === abs) {
        names.set(path.basename(filePath), false);
      } else if (filePath.startsWith(prefix)) {
        const rel = filePath.slice(prefix.length);
        const top = rel.split(path.sep)[0];
        if (top) names.set(top, true);
      }
    }
    for (const dirPath of this.overlayDirs) {
      if (dirPath !== abs && path.dirname(dirPath) === abs) {
        names.set(path.basename(dirPath), true);
      }
    }

    const sorted = Array.from(names.entries()).sort(([a], [b]) => a.localeCompare(b));
    const withFileTypes = typeof options === 'object' && Boolean(options?.withFileTypes);
    if (withFileTypes) {
      return sorted.map(([name, isDir]) => ({
        name,
        parentPath: abs,
        path: abs,
        isDirectory: () => isDir,
        isFile: () => !isDir,
        isSymbolicLink: () => false,
        isFIFO: () => false,
        isSocket: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
      }));
    }
    return sorted.map(([name]) => name);
  }

  statSync(p) {
    this.stats.reads += 1;
    const abs = this.resolvePath(p);
    if (this.mode === 'passthrough') return fs.statSync(abs);

    if (this.overlayFiles.has(abs)) {
      const f = this.overlayFiles.get(abs);
      return makeStats({ isFile: true, size: f.data.byteLength, mtimeMs: f.mtimeMs, mode: f.mode });
    }
    if (this.overlayDirs.has(abs)) {
      return makeStats({ isDirectory: true, size: 0, mtimeMs: Date.now(), mode: 0o755 });
    }
    if (this.#canFallthroughToHost(abs) && fs.existsSync(abs)) {
      return fs.statSync(abs);
    }
    throw makeFsError('ENOENT', `no such file or directory, stat '${abs}'`, abs);
  }

  lstatSync(p) {
    return this.statSync(p);
  }

  realpathSync(p) {
    const abs = this.resolvePath(p);
    if (!this.existsSync(abs)) {
      throw makeFsError('ENOENT', `no such file or directory, realpath '${abs}'`, abs);
    }
    return abs;
  }

  accessSync(p) {
    if (!this.existsSync(p)) {
      const abs = this.resolvePath(p);
      throw makeFsError('ENOENT', `no such file or directory, access '${abs}'`, abs);
    }
  }

  createReadStream(p, options) {
    const buf = this.readFileSync(p);
    const encoding = typeof options === 'string' ? options : options?.encoding;
    return Readable.from(encoding ? [buf.toString(encoding)] : [buf]);
  }

  createWriteStream(p, options) {
    return new Writable(this.#writeOptions(p, options));
  }

  #writeOptions(p, options) {
    const abs = this.resolvePath(p);
    this.#ensureWritable(abs);
    const chunks = [];
    const vfs = this;
    return {
      write(chunk, enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc));
        cb();
      },
      final(cb) {
        try {
          vfs.writeFileSync(abs, Buffer.concat(chunks), options);
          cb();
        } catch (err) {
          cb(err);
        }
      },
    };
  }

  /**
   * Build virtualized `node:fs` and `node:fs/promises` modules bound to this VFS.
   */
  createNodeFsModules() {
    const vfs = this;
    class WriteStream extends Writable {
      constructor(p, options) {
        super(vfs.#writeOptions(p, options));
        this.path = p;
      }
    }

    const promises = {
      // Keep the handle in the VFS. A native fd would bypass the overlay and
      // outlive per-test rollback. Reject unsupported modes before any write.
      open: async (p, flags = 'r') => {
        const abs = vfs.resolvePath(p);
        if (flags !== 'r' && flags !== fs.constants.O_RDONLY) {
          throw makeFsError('ENOTSUP', 'virtual file handles are read-only', abs);
        }
        const stat = vfs.statSync(abs);
        const bytes = vfs.readFileSync(abs);
        let offset = 0;
        let closed = false;
        const check = () => {
          if (closed) throw makeFsError('EBADF', 'file closed', abs);
        };
        const close = async () => { closed = true; };
        return {
          close,
          [Symbol.asyncDispose]: close,
          async stat() {
            check();
            return stat;
          },
          async readFile(options) {
            check();
            const encoding = typeof options === 'string' ? options : options?.encoding;
            const rest = bytes.subarray(offset);
            const result = encoding ? rest.toString(encoding) : Buffer.from(rest);
            offset = bytes.length;
            return result;
          },
        };
      },
      readFile: async (p, opts) => vfs.readFileSync(p, opts),
      writeFile: async (p, data, opts) => vfs.writeFileSync(p, data, opts),
      appendFile: async (p, data, opts) => vfs.appendFileSync(p, data, opts),
      mkdir: async (p, opts) => vfs.mkdirSync(p, opts),
      mkdtemp: async (prefix) => vfs.mkdtempSync(prefix),
      truncate: async (p, len) => vfs.truncateSync(p, len),
      unlink: async (p) => vfs.unlinkSync(p),
      rm: async (p, opts) => vfs.rmSync(p, opts),
      rmdir: async (p, opts) => vfs.rmSync(p, opts),
      rename: async (o, n) => vfs.renameSync(o, n),
      copyFile: async (s, d) => vfs.copyFileSync(s, d),
      readdir: async (p, opts) => vfs.readdirSync(p, opts),
      stat: async (p) => vfs.statSync(p),
      lstat: async (p) => vfs.lstatSync(p),
      realpath: async (p) => vfs.realpathSync(p),
      access: async (p) => vfs.accessSync(p),
      constants: fs.constants,
    };

    const callbackWrap = (fn) => (...args) => {
      const cb = args.pop();
      queueMicrotask(() => {
        try {
          const res = fn(...args);
          cb(null, res);
        } catch (err) {
          cb(err);
        }
      });
    };

    const realpathSyncFn = (p) => vfs.realpathSync(p);
    realpathSyncFn.native = realpathSyncFn;

    const syncApi = {
      existsSync: (p) => vfs.existsSync(p),
      readFileSync: (p, opts) => vfs.readFileSync(p, opts),
      writeFileSync: (p, data, opts) => vfs.writeFileSync(p, data, opts),
      appendFileSync: (p, data, opts) => vfs.appendFileSync(p, data, opts),
      mkdirSync: (p, opts) => vfs.mkdirSync(p, opts),
      mkdtempSync: (prefix) => vfs.mkdtempSync(prefix),
      truncateSync: (p, len) => vfs.truncateSync(p, len),
      unlinkSync: (p) => vfs.unlinkSync(p),
      rmSync: (p, opts) => vfs.rmSync(p, opts),
      rmdirSync: (p, opts) => vfs.rmSync(p, opts),
      renameSync: (o, n) => vfs.renameSync(o, n),
      copyFileSync: (s, d) => vfs.copyFileSync(s, d),
      readdirSync: (p, opts) => vfs.readdirSync(p, opts),
      statSync: (p) => vfs.statSync(p),
      lstatSync: (p) => vfs.lstatSync(p),
      realpathSync: realpathSyncFn,
      accessSync: (p) => vfs.accessSync(p),
      createReadStream: (p, opts) => vfs.createReadStream(p, opts),
      WriteStream,
      createWriteStream: (p, opts) => new WriteStream(p, opts),

      readFile: callbackWrap((p, opts) => vfs.readFileSync(p, opts)),
      writeFile: callbackWrap((p, data, opts) => vfs.writeFileSync(p, data, opts)),
      appendFile: callbackWrap((p, data, opts) => vfs.appendFileSync(p, data, opts)),
      mkdir: callbackWrap((p, opts) => vfs.mkdirSync(p, opts)),
      unlink: callbackWrap((p) => vfs.unlinkSync(p)),
      rm: callbackWrap((p, opts) => vfs.rmSync(p, opts)),
      rename: callbackWrap((o, n) => vfs.renameSync(o, n)),
      readdir: callbackWrap((p, opts) => vfs.readdirSync(p, opts)),
      stat: callbackWrap((p) => vfs.statSync(p)),
      lstat: callbackWrap((p) => vfs.lstatSync(p)),
      realpath: callbackWrap((p) => vfs.realpathSync(p)),
      access: callbackWrap((p) => vfs.accessSync(p)),

      promises,
      constants: fs.constants,
    };

    return { fs: syncApi, fsPromises: promises };
  }
}

function makeFsError(code, message, p) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.path = p;
  return err;
}

function makeStats({ isFile = false, isDirectory = false, size = 0, mtimeMs = Date.now(), mode = 0o644 }) {
  const d = new Date(mtimeMs);
  return {
    size,
    mode,
    mtimeMs,
    atimeMs: mtimeMs,
    ctimeMs: mtimeMs,
    birthtimeMs: mtimeMs,
    mtime: d,
    atime: d,
    ctime: d,
    birthtime: d,
    isFile: () => isFile,
    isDirectory: () => isDirectory,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
  };
}
