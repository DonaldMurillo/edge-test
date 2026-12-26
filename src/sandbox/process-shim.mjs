import { EventEmitter } from 'node:events';
import { ERROR_CODES } from '../protocol.mjs';

/**
 * Isolated `process` shim per v8::Context realm.
 *
 * Prevents cross-test pollution of `process.env`, `process.cwd()`, `process.argv`,
 * and prevents `process.exit(code)` from killing the shared V8 Isolate worker!
 */
export function createProcessShim({ vfs, baseEnv = process.env, argv = ['node', 'edge-test'], onWrite = null } = {}) {
  const emitter = new EventEmitter();
  const envCopy = { ...baseEnv };

  const makeStream = (streamName) => ({
    isTTY: false,
    write(chunk) {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (onWrite) onWrite(streamName, text);
      return true;
    },
    end() {},
    on() { return this; },
    once() { return this; },
    off() { return this; },
  });

  const startHr = process.hrtime.bigint();

  const proc = Object.assign(emitter, {
    env: envCopy,
    argv: argv.slice(),
    argv0: argv[0] || 'node',
    execArgv: [],
    execPath: process.execPath,
    platform: process.platform,
    arch: process.arch,
    version: process.version,
    versions: { ...process.versions },
    pid: process.pid,
    ppid: process.ppid,
    stdout: makeStream('stdout'),
    stderr: makeStream('stderr'),
    cwd() {
      return vfs ? vfs.cwd : process.cwd();
    },
    chdir(dir) {
      if (!vfs) throw new Error('chdir is unavailable without VFS');
      const abs = vfs.resolvePath(dir);
      if (!vfs.existsSync(abs) || !vfs.statSync(abs).isDirectory()) {
        const err = new Error(`ENOENT: no such file or directory, chdir '${dir}'`);
        err.code = 'ENOENT';
        throw err;
      }
      vfs.cwd = abs;
    },
    exit(code = 0) {
      const err = new Error(`${ERROR_CODES.PROCESS_EXIT}: process.exit(${code}) intercepted by edge-test isolate sandbox`);
      err.code = ERROR_CODES.PROCESS_EXIT;
      err.exitCode = code;
      throw err;
    },
    abort() {
      const err = new Error(`${ERROR_CODES.PROCESS_EXIT}: process.abort() intercepted by edge-test isolate sandbox`);
      err.code = ERROR_CODES.PROCESS_EXIT;
      throw err;
    },
    nextTick(fn, ...args) {
      queueMicrotask(() => fn(...args));
    },
    uptime() {
      return Number(process.hrtime.bigint() - startHr) / 1e9;
    },
    hrtime: Object.assign(
      (prev) => process.hrtime(prev),
      { bigint: () => process.hrtime.bigint() }
    ),
    emitWarning(warning, typeOrOpts, code) {
      let err;
      if (warning instanceof Error || (warning && typeof warning === 'object' && 'message' in warning)) {
        err = warning;
      } else {
        err = new Error(String(warning));
        err.name =
          typeof typeOrOpts === 'string'
            ? typeOrOpts
            : (typeOrOpts && typeof typeOrOpts === 'object' && typeOrOpts.type) || 'Warning';
        if (code) err.code = code;
        else if (typeOrOpts && typeof typeOrOpts === 'object' && typeOrOpts.code) err.code = typeOrOpts.code;
      }
      emitter.emit('warning', err);
    },
    memoryUsage: () => process.memoryUsage(),
    cpuUsage: (prev) => process.cpuUsage(prev),
    kill() {
      throw new Error('process.kill() is blocked inside edge-test isolate sandbox');
    },
  });

  return proc;
}
