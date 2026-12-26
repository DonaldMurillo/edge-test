import util from 'node:util';

/**
 * Per-context structured console capture so concurrent tests running across
 * isolates never garble stdout/stderr streams.
 */
export function createConsoleCapture({ enabled = true } = {}) {
  const entries = [];
  const timers = new Map();
  const counters = new Map();

  const record = (level, args) => {
    const message = util.format(...args);
    const item = { level, message, timestamp: Date.now() };
    entries.push(item);
    if (!enabled) {
      const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
      stream.write(`${message}\n`);
    }
  };

  const sandboxConsole = {
    log: (...args) => record('log', args),
    info: (...args) => record('info', args),
    debug: (...args) => record('debug', args),
    warn: (...args) => record('warn', args),
    error: (...args) => record('error', args),
    dir: (obj, opts) => record('log', [util.inspect(obj, opts)]),
    trace: (...args) => record('trace', [...args, new Error('Trace').stack]),
    assert: (cond, ...args) => {
      if (!cond) record('error', ['Assertion failed:', ...args]);
    },
    time: (label = 'default') => {
      timers.set(String(label), performance.now());
    },
    timeEnd: (label = 'default') => {
      const key = String(label);
      const start = timers.get(key);
      timers.delete(key);
      if (start !== undefined) {
        record('log', [`${key}: ${(performance.now() - start).toFixed(3)}ms`]);
      }
    },
    count: (label = 'default') => {
      const key = String(label);
      const n = (counters.get(key) || 0) + 1;
      counters.set(key, n);
      record('log', [`${key}: ${n}`]);
    },
    countReset: (label = 'default') => {
      counters.delete(String(label));
    },
    clear: () => {},
    group: (...args) => { if (args.length) record('log', args); },
    groupCollapsed: (...args) => { if (args.length) record('log', args); },
    groupEnd: () => {},
    table: (data) => record('log', [util.inspect(data)]),
  };

  return {
    console: sandboxConsole,
    entries,
    drain() {
      const copy = entries.slice();
      entries.length = 0;
      return copy;
    },
    appendRaw(stream, text) {
      entries.push({ level: stream === 'stderr' ? 'error' : 'log', message: text.replace(/\n$/, ''), timestamp: Date.now() });
    },
  };
}
