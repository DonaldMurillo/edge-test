import util from 'node:util';

export class AssertionError extends Error {
  constructor(message, { actual, expected, operator } = {}) {
    super(message);
    this.name = 'AssertionError';
    this.actual = actual;
    this.expected = expected;
    this.operator = operator;
  }
}

function fmt(val) {
  if (val && typeof val === 'object' && typeof val.nodeType === 'number') {
    if (typeof val.outerHTML === 'string') {
      const html = val.outerHTML.replace(/\s+/g, ' ').trim();
      return html.length > 160 ? `${html.slice(0, 157)}...` : html;
    }
    if (typeof val.nodeName === 'string') {
      return `[DOMNode ${val.nodeName}]`;
    }
  }
  return util.inspect(val, {
    depth: 4,
    maxArrayLength: 50,
    maxStringLength: 300,
    colors: false,
    compact: true,
    breakLength: 100,
  });
}

const ASYMMETRIC_SYM = Symbol('edge.asymmetricMatcher');

function isAsymmetric(v) {
  return Boolean(v && typeof v === 'object' && v[ASYMMETRIC_SYM] === true);
}

/**
 * Cross-realm-safe structural deep equality.
 * Handles objects, arrays, Dates, RegExps, Maps, Sets, Buffers, TypedArrays,
 * Errors, and asymmetric matchers (`expect.any`, `expect.toBeOneOf`, etc.)
 * created inside isolated `vm.Context` realms seamlessly.
 */
export function deepEqual(a, b, strict = false, seen = new Map(), customTesters = null) {
  if (isAsymmetric(b)) return b.asymmetricMatch(a);
  if (isAsymmetric(a)) return a.asymmetricMatch(b);
  if (customTesters && customTesters.length > 0) {
    const testerCtx = {
      equals: (x, y, extra = null) => deepEqual(x, y, strict, new Map(seen), extra || null),
    };
    for (const tester of customTesters) {
      const res = tester.call(testerCtx, a, b, customTesters);
      if (res !== undefined) return Boolean(res);
    }
  }
  if (Object.is(a, b)) return true;
  if (typeof a === 'number' && typeof b === 'number' && a === b) {
    // Allow +0 === -0 in non-strict mode
    return !strict;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }

  // Cycle protection
  if (seen.get(a) === b) return true;
  seen.set(a, b);

  // Arrays
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (strict && ((i in a) !== (i in b))) return false;
      if (!deepEqual(a[i], b[i], strict, seen, customTesters)) return false;
    }
    return true;
  }

  // Dates
  if (util.types.isDate(a) || util.types.isDate(b)) {
    return util.types.isDate(a) && util.types.isDate(b) && Object.is(a.getTime(), b.getTime());
  }

  // RegExps
  if (util.types.isRegExp(a) || util.types.isRegExp(b)) {
    return util.types.isRegExp(a) && util.types.isRegExp(b) && a.source === b.source && a.flags === b.flags;
  }

  // TypedArrays / Buffers
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
    if (a.byteLength !== b.byteLength) return false;
    const va = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const vb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < va.length; i += 1) {
      if (va[i] !== vb[i]) return false;
    }
    return true;
  }

  // Maps (supports both primitive keys and structural object/Map keys)
  if (util.types.isMap(a) || util.types.isMap(b)) {
    if (!util.types.isMap(a) || !util.types.isMap(b) || a.size !== b.size) return false;
    const matchedBKeys = new Set();
    for (const [k, v] of a) {
      if (b.has(k) && !matchedBKeys.has(k) && deepEqual(v, b.get(k), strict, new Map(seen))) {
        matchedBKeys.add(k);
        continue;
      }
      let found = false;
      for (const [bk, bv] of b) {
        if (matchedBKeys.has(bk)) continue;
        if (deepEqual(k, bk, strict, new Map(seen)) && deepEqual(v, bv, strict, new Map(seen))) {
          matchedBKeys.add(bk);
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

  // Sets
  if (util.types.isSet(a) || util.types.isSet(b)) {
    if (!util.types.isSet(a) || !util.types.isSet(b) || a.size !== b.size) return false;
    for (const v of a) {
      let found = false;
      for (const bv of b) {
        if (deepEqual(v, bv, strict, new Map(seen))) {
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

  // Errors
  if (util.types.isNativeError(a) || util.types.isNativeError(b)) {
    return util.types.isNativeError(a) && util.types.isNativeError(b) && a.name === b.name && a.message === b.message;
  }

  // Plain / class objects
  if (strict) {
    const aName = a.constructor?.name;
    const bName = b.constructor?.name;
    if (aName !== bName) return false;
  }

  const keysA = Object.keys(a).filter((k) => strict || a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => strict || b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;

  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k], strict, seen, customTesters)) return false;
  }
  return true;
}

function matchesSubset(actual, subset) {
  if (isAsymmetric(subset)) return subset.asymmetricMatch(actual);
  if (Object.is(actual, subset)) return true;
  if (subset === null || typeof subset !== 'object') return deepEqual(actual, subset);
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(subset)) {
    if (!Array.isArray(actual) || actual.length !== subset.length) return false;
    return subset.every((item, i) => matchesSubset(actual[i], item));
  }
  for (const key of Object.keys(subset)) {
    if (!(key in actual)) return false;
    if (!matchesSubset(actual[key], subset[key])) return false;
  }
  return true;
}

function dedentSnapshot(str) {
  const raw = String(str).replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  if (lines.length <= 1) return raw.trim();
  const nonEmpty = lines.slice(1).filter((l) => l.trim().length > 0);
  const minIndent = nonEmpty.reduce((min, l) => {
    const m = l.match(/^(\s*)/);
    return Math.min(min, m ? m[1].length : 0);
  }, Infinity);
  const strip = Number.isFinite(minIndent) ? minIndent : 0;
  return lines
    .map((l, idx) => (idx === 0 ? l : l.slice(strip)))
    .join('\n')
    .trim();
}

export function prettyFormatSnapshot(val, indent = 0, seen = new Set()) {
  if (val === null) return 'null';
  if (val === undefined) return 'undefined';
  const t = typeof val;
  if (t === 'boolean') return String(val);
  if (t === 'number') return Object.is(val, -0) ? '-0' : String(val);
  if (t === 'bigint') return `${val}n`;
  if (t === 'symbol') return val.toString();
  if (t === 'string') return `"${val}"`;
  if (t === 'function') return `[Function ${val.name || 'anonymous'}]`;
  if (util.types.isRegExp(val)) return val.toString();
  if (util.types.isDate(val)) return Number.isNaN(val.getTime()) ? 'Date { NaN }' : val.toISOString();

  if (seen.has(val)) return '[Circular]';
  seen.add(val);

  const pad = '  '.repeat(indent);
  const childPad = '  '.repeat(indent + 1);

  if (Array.isArray(val)) {
    if (val.length === 0) {
      seen.delete(val);
      return '[]';
    }
    const items = val.map((item) => `${childPad}${prettyFormatSnapshot(item, indent + 1, seen)},`);
    seen.delete(val);
    return `[\n${items.join('\n')}\n${pad}]`;
  }

  const ctorName = val.constructor && val.constructor.name && val.constructor.name !== 'Object' ? `${val.constructor.name} ` : '';
  const keys = Object.keys(val).sort();
  if (keys.length === 0) {
    seen.delete(val);
    return `${ctorName}{}`;
  }
  const entries = keys.map((k) => `${childPad}"${k}": ${prettyFormatSnapshot(val[k], indent + 1, seen)},`);
  seen.delete(val);
  return `${ctorName}{\n${entries.join('\n')}\n${pad}}`;
}

function matchesVitestSnapshot(received, expectedSnap) {
  if (expectedSnap === undefined) return false;
  const dedented = dedentSnapshot(expectedSnap).replace(/\r\n/g, '\n');
  if (typeof received === 'string') {
    const normalizedRecv = received.replace(/\r\n/g, '\n');
    const rawQuoted = `"${normalizedRecv}"`;
    const jsonQuoted = JSON.stringify(normalizedRecv);
    if (dedented === rawQuoted || dedented === jsonQuoted || dedented === normalizedRecv) {
      return true;
    }
    if (dedented.startsWith('"') && dedented.endsWith('"')) {
      const inner = dedented.slice(1, -1);
      if (inner === normalizedRecv || inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') === normalizedRecv) {
        return true;
      }
    }
    return false;
  }
  const pretty = prettyFormatSnapshot(received).replace(/\r\n/g, '\n');
  if (pretty === dedented) return true;
  const formatted = fmt(received).replace(/\r\n/g, '\n');
  if (formatted === dedented) return true;
  // Allow only trailing-comma formatting parity between Jest/Vitest object snapshots
  const stripTrailingComma = (s) => s.replace(/,(\s*[\]}])/g, '$1');
  return stripTrailingComma(pretty) === stripTrailingComma(dedented);
}

function makeMatchers(
  received,
  isNot = false,
  customMatchers = null,
  snapshotContext = null,
  customTesters = null,
  onAssertion = null
) {
  const assertCond = (pass, messageOrFn, extra = {}) => {
    if (onAssertion) onAssertion();
    const ok = isNot ? !pass : pass;
    if (!ok) {
      const message = typeof messageOrFn === 'function' ? messageOrFn() : messageOrFn;
      throw new AssertionError(isNot ? `Expected NOT: ${message}` : message, {
        actual: received,
        ...extra,
      });
    }
  };

  const matchers = {
    toBe(expected) {
      assertCond(Object.is(received, expected), () => `Expected ${fmt(received)} to be ${fmt(expected)}`, {
        expected,
        operator: 'toBe',
      });
    },
    toEqual(expected) {
      assertCond(deepEqual(received, expected, false, new Map(), customTesters), () => `Expected ${fmt(received)} to equal ${fmt(expected)}`, {
        expected,
        operator: 'toEqual',
      });
    },
    toStrictEqual(expected) {
      assertCond(deepEqual(received, expected, true, new Map(), customTesters), () => `Expected ${fmt(received)} to strictly equal ${fmt(expected)}`, {
        expected,
        operator: 'toStrictEqual',
      });
    },
    toBeTruthy() {
      assertCond(Boolean(received), () => `Expected ${fmt(received)} to be truthy`, { operator: 'toBeTruthy' });
    },
    toBeFalsy() {
      assertCond(!received, () => `Expected ${fmt(received)} to be falsy`, { operator: 'toBeFalsy' });
    },
    toBeNull() {
      assertCond(received === null, () => `Expected ${fmt(received)} to be null`, { expected: null, operator: 'toBeNull' });
    },
    toBeUndefined() {
      assertCond(received === undefined, () => `Expected ${fmt(received)} to be undefined`, {
        expected: undefined,
        operator: 'toBeUndefined',
      });
    },
    toBeDefined() {
      assertCond(received !== undefined, `Expected value to be defined`, { operator: 'toBeDefined' });
    },
    toBeNaN() {
      assertCond(Number.isNaN(received), () => `Expected ${fmt(received)} to be NaN`, { operator: 'toBeNaN' });
    },
    toBeTypeOf(expectedType) {
      const actualType = typeof received;
      assertCond(actualType === expectedType, () => `Expected typeof ${fmt(received)} (${actualType}) to be ${fmt(expectedType)}`, {
        actual: actualType,
        expected: expectedType,
        operator: 'toBeTypeOf',
      });
    },
    toBeGreaterThan(n) {
      assertCond(received > n, () => `Expected ${fmt(received)} > ${fmt(n)}`, { expected: n, operator: '>' });
    },
    greaterThan(n) {
      return matchers.toBeGreaterThan(n);
    },
    toBeGreaterThanOrEqual(n) {
      assertCond(received >= n, () => `Expected ${fmt(received)} >= ${fmt(n)}`, { expected: n, operator: '>=' });
    },
    greaterThanOrEqual(n) {
      return matchers.toBeGreaterThanOrEqual(n);
    },
    toBeLessThan(n) {
      assertCond(received < n, () => `Expected ${fmt(received)} < ${fmt(n)}`, { expected: n, operator: '<' });
    },
    lessThan(n) {
      return matchers.toBeLessThan(n);
    },
    toBeLessThanOrEqual(n) {
      assertCond(received <= n, () => `Expected ${fmt(received)} <= ${fmt(n)}`, { expected: n, operator: '<=' });
    },
    lessThanOrEqual(n) {
      return matchers.toBeLessThanOrEqual(n);
    },
    toBeCloseTo(expected, precision = 2) {
      const diff = Math.abs(received - expected);
      const maxDiff = Math.pow(10, -precision) / 2;
      assertCond(diff < maxDiff, () => `Expected ${fmt(received)} to be close to ${fmt(expected)} (precision ${precision})`, {
        expected,
        operator: 'toBeCloseTo',
      });
    },
    toContain(item) {
      let pass = false;
      if (typeof received === 'string') {
        pass = received.includes(String(item));
      } else if (Array.isArray(received)) {
        pass = received.includes(item);
      } else if (util.types.isSet(received)) {
        pass = received.has(item);
      } else if (received && typeof received === 'object') {
        if (typeof received[Symbol.iterator] === 'function') {
          for (const el of received) {
            if (Object.is(el, item)) {
              pass = true;
              break;
            }
          }
        } else if (typeof received.length === 'number') {
          for (let i = 0; i < received.length; i += 1) {
            if (Object.is(received[i], item)) {
              pass = true;
              break;
            }
          }
        }
      }
      assertCond(pass, () => `Expected ${fmt(received)} to contain ${fmt(item)}`, { expected: item, operator: 'toContain' });
    },
    include(item) {
      return matchers.toContain(item);
    },
    includes(item) {
      return matchers.toContain(item);
    },
    contains(item) {
      return matchers.toContain(item);
    },
    toContainEqual(item) {
      const pass = Array.isArray(received) && received.some((el) => deepEqual(el, item, false, new Map(), customTesters));
      assertCond(pass, () => `Expected ${fmt(received)} to contain equal ${fmt(item)}`, {
        expected: item,
        operator: 'toContainEqual',
      });
    },
    toHaveLength(len) {
      const actualLen = received?.length ?? received?.size;
      assertCond(actualLen === len, `Expected length ${len}, received ${fmt(actualLen)}`, {
        expected: len,
        actual: actualLen,
        operator: 'toHaveLength',
      });
    },
    toMatch(pattern) {
      const str = String(received);
      const pass = util.types.isRegExp(pattern) ? pattern.test(str) : str.includes(String(pattern));
      assertCond(pass, `Expected ${fmt(received)} to match ${fmt(pattern)}`, { expected: pattern, operator: 'toMatch' });
    },
    toMatchObject(subset) {
      assertCond(matchesSubset(received, subset), `Expected ${fmt(received)} to match object ${fmt(subset)}`, {
        expected: subset,
        operator: 'toMatchObject',
      });
    },
    toHaveProperty(keyPath, expectedValue) {
      const parts = Array.isArray(keyPath) ? keyPath : String(keyPath).split('.');
      let cur = received;
      let exists = cur != null;
      for (const part of parts) {
        if (cur == null || !(part in Object(cur))) {
          exists = false;
          break;
        }
        cur = cur[part];
      }
      const pass = arguments.length >= 2 ? exists && deepEqual(cur, expectedValue, false) : exists;
      assertCond(
        pass,
        arguments.length >= 2
          ? `Expected property "${keyPath}" to equal ${fmt(expectedValue)}, received ${fmt(cur)}`
          : `Expected object to have property "${keyPath}"`,
        { expected: expectedValue, actual: cur, operator: 'toHaveProperty' }
      );
    },
    toBeInstanceOf(ctor) {
      let pass = false;
      if (received != null && typeof ctor === 'function') {
        if (received instanceof ctor) {
          pass = true;
        } else if (ctor.name === 'Error' && util.types.isNativeError(received)) {
          pass = true;
        } else {
          let proto = Object.getPrototypeOf(received);
          while (proto) {
            if (proto.constructor?.name === ctor.name) {
              pass = true;
              break;
            }
            proto = Object.getPrototypeOf(proto);
          }
        }
      }
      assertCond(pass, `Expected ${fmt(received)} to be instance of ${ctor?.name || ctor}`, {
        expected: ctor?.name,
        operator: 'toBeInstanceOf',
      });
    },
    toThrow(expected) {
      if (typeof received !== 'function') {
        throw new AssertionError(`Expected a function for toThrow(), got ${typeof received}`);
      }
      let threw = false;
      let err;
      try {
        received();
      } catch (e) {
        threw = true;
        err = e;
      }
      if (!threw) {
        assertCond(false, `Expected function to throw${expected ? ` matching ${fmt(expected)}` : ''}`, {
          operator: 'toThrow',
        });
        return;
      }
      const pass = matchError(err, expected);
      assertCond(pass, `Expected thrown error ${fmt(err?.message || err)} to match ${fmt(expected)}`, {
        actual: err,
        expected,
        operator: 'toThrow',
      });
    },
    toThrowError(expected) {
      return matchers.toThrow(expected);
    },
    toBeOneOf(candidates) {
      const pass = Array.isArray(candidates) && candidates.some((cand) => deepEqual(received, cand, false, new Map(), customTesters));
      assertCond(pass, `Expected ${fmt(received)} to be one of ${fmt(candidates)}`, {
        expected: candidates,
        operator: 'toBeOneOf',
      });
    },
    toSatisfy(predicate, msg) {
      const pass = typeof predicate === 'function' && Boolean(predicate(received));
      assertCond(pass, msg || `Expected ${fmt(received)} to satisfy predicate`, {
        operator: 'toSatisfy',
      });
    },

    // Mock / Spy matchers
    toHaveBeenCalled() {
      const calls = getMockCalls(received);
      assertCond(calls.length > 0, `Expected mock function to have been called`, { operator: 'toHaveBeenCalled' });
    },
    toBeCalled() {
      return matchers.toHaveBeenCalled();
    },
    toHaveBeenCalledOnce() {
      const calls = getMockCalls(received);
      assertCond(calls.length === 1, `Expected mock to be called once, but was called ${calls.length} times`, {
        actual: calls.length,
        expected: 1,
        operator: 'toHaveBeenCalledOnce',
      });
    },
    toHaveBeenCalledTimes(n) {
      const calls = getMockCalls(received);
      assertCond(calls.length === n, `Expected mock to be called ${n} times, but was called ${calls.length} times`, {
        actual: calls.length,
        expected: n,
        operator: 'toHaveBeenCalledTimes',
      });
    },
    toBeCalledTimes(n) {
      return matchers.toHaveBeenCalledTimes(n);
    },
    toHaveBeenCalledWith(...expectedArgs) {
      const calls = getMockCalls(received);
      const pass = calls.some((c) => deepEqual(Array.isArray(c) ? c : c.args, expectedArgs, false));
      assertCond(
        pass,
        `Expected mock to have been called with ${fmt(expectedArgs)}, actual calls: ${fmt(calls)}`,
        { expected: expectedArgs, actual: calls, operator: 'toHaveBeenCalledWith' }
      );
    },
    toBeCalledWith(...expectedArgs) {
      return matchers.toHaveBeenCalledWith(...expectedArgs);
    },
    toHaveBeenCalledExactlyOnceWith(...expectedArgs) {
      const calls = getMockCalls(received);
      const firstArgs = calls.length === 1 ? (Array.isArray(calls[0]) ? calls[0] : calls[0]?.args) : null;
      const pass = calls.length === 1 && deepEqual(firstArgs, expectedArgs, false);
      assertCond(
        pass,
        `Expected mock to have been called exactly once with ${fmt(expectedArgs)}, actual calls (${calls.length}): ${fmt(calls)}`,
        { expected: expectedArgs, actual: calls, operator: 'toHaveBeenCalledExactlyOnceWith' }
      );
    },
    toHaveBeenNthCalledWith(nth, ...expectedArgs) {
      const calls = getMockCalls(received);
      const entry = calls[nth - 1];
      const actualArgs = Array.isArray(entry) ? entry : entry?.args;
      assertCond(
        deepEqual(actualArgs, expectedArgs, false),
        `Expected call #${nth} to be ${fmt(expectedArgs)}, received ${fmt(actualArgs)}`,
        { expected: expectedArgs, actual: actualArgs, operator: 'toHaveBeenNthCalledWith' }
      );
    },
    toHaveBeenLastCalledWith(...expectedArgs) {
      const calls = getMockCalls(received);
      const entry = calls[calls.length - 1];
      const last = Array.isArray(entry) ? entry : entry?.args;
      assertCond(deepEqual(last, expectedArgs, false), () => `Expected last call to be ${fmt(expectedArgs)}, received ${fmt(last)}`, {
        expected: expectedArgs,
        actual: last,
        operator: 'toHaveBeenLastCalledWith',
      });
    },
    lastCalledWith(...expectedArgs) {
      return matchers.toHaveBeenLastCalledWith(...expectedArgs);
    },
    nthCalledWith(nth, ...expectedArgs) {
      return matchers.toHaveBeenNthCalledWith(nth, ...expectedArgs);
    },
    toHaveReturned() {
      getMockCalls(received);
      const results = received.mock.results || [];
      const count = results.filter((r) => r.type === 'return').length;
      assertCond(count > 0, `Expected mock to have returned at least once`, {
        actual: count,
        operator: 'toHaveReturned',
      });
    },
    toReturn() {
      return matchers.toHaveReturned();
    },
    toHaveReturnedTimes(n) {
      getMockCalls(received);
      const results = received.mock.results || [];
      const count = results.filter((r) => r.type === 'return').length;
      assertCond(count === n, `Expected mock to have returned ${n} times, but returned ${count} times`, {
        expected: n,
        actual: count,
        operator: 'toHaveReturnedTimes',
      });
    },
    toReturnTimes(n) {
      return matchers.toHaveReturnedTimes(n);
    },
    toHaveReturnedWith(expectedVal) {
      getMockCalls(received);
      const results = received.mock.results || [];
      const pass = results.some((r) => r.type === 'return' && deepEqual(r.value, expectedVal, false));
      assertCond(pass, () => `Expected mock to have returned ${fmt(expectedVal)}`, {
        expected: expectedVal,
        operator: 'toHaveReturnedWith',
      });
    },
    toReturnWith(expectedVal) {
      return matchers.toHaveReturnedWith(expectedVal);
    },
    toHaveLastReturnedWith(expectedVal) {
      getMockCalls(received);
      const results = received.mock.results || [];
      const last = results[results.length - 1];
      const pass = Boolean(last && last.type === 'return' && deepEqual(last.value, expectedVal, false));
      assertCond(pass, () => `Expected last return value to be ${fmt(expectedVal)}, received ${fmt(last?.value)}`, {
        expected: expectedVal,
        actual: last?.value,
        operator: 'toHaveLastReturnedWith',
      });
    },
    toHaveNthReturnedWith(nth, expectedVal) {
      getMockCalls(received);
      const results = received.mock.results || [];
      const entry = results[nth - 1];
      const pass = Boolean(entry && entry.type === 'return' && deepEqual(entry.value, expectedVal, false));
      assertCond(pass, () => `Expected return #${nth} to be ${fmt(expectedVal)}, received ${fmt(entry?.value)}`, {
        expected: expectedVal,
        actual: entry?.value,
        operator: 'toHaveNthReturnedWith',
      });
    },
    toMatchInlineSnapshot(expectedSnap) {
      const pass = matchesVitestSnapshot(received, expectedSnap);
      assertCond(pass, `Expected inline snapshot to match`, {
        actual: typeof received === 'string' ? `"${received}"` : fmt(received),
        expected: expectedSnap,
        operator: 'toMatchInlineSnapshot',
      });
    },
    toMatchSnapshot(hintOrMatchers, maybeHint) {
      if (!snapshotContext) {
        throw new AssertionError(`toMatchSnapshot() requires snapshot context`);
      }
      let target = received;
      let hint = typeof hintOrMatchers === 'string' ? hintOrMatchers : maybeHint;
      if (hintOrMatchers && typeof hintOrMatchers === 'object') {
        // Validate property matchers first and redact matched dynamic properties for snapshot comparison
        const clone = Array.isArray(received) ? [...received] : { ...(received || {}) };
        for (const [k, matcher] of Object.entries(hintOrMatchers)) {
          if (!deepEqual(received?.[k], matcher, false, new Map(), customTesters)) {
            throw new AssertionError(`Snapshot property matcher failed for key "${k}"`, {
              actual: received?.[k],
              expected: matcher,
              operator: 'toMatchSnapshot',
            });
          }
          clone[k] = isAsymmetric(matcher) ? matcher.name || 'Any<Matcher>' : matcher;
        }
        target = clone;
      }
      const expectedSnap = snapshotContext.nextSnapshot(hint);
      const pass = expectedSnap !== undefined && matchesVitestSnapshot(target, expectedSnap);
      if (!pass && snapshotContext.updateSnapshots && typeof snapshotContext.writeSnapshot === 'function') {
        if (onAssertion) onAssertion();
        snapshotContext.writeSnapshot(snapshotContext.lastKey, prettyFormatSnapshot(target));
        return;
      }
      if (expectedSnap === undefined) {
        if (onAssertion) onAssertion();
        throw new AssertionError(`Snapshot "${snapshotContext.lastKey}" not found in .snap file (run with -u to write)`, {
          operator: 'toMatchSnapshot',
        });
      }
      assertCond(pass, `Snapshot "${snapshotContext.lastKey}" did not match`, {
        actual: typeof target === 'string' ? `"${target}"` : prettyFormatSnapshot(target),
        expected: expectedSnap,
        operator: 'toMatchSnapshot',
      });
    },
    toThrowErrorMatchingSnapshot(hint) {
      if (typeof received !== 'function') {
        throw new AssertionError(`Expected a function for toThrowErrorMatchingSnapshot()`);
      }
      if (!snapshotContext) {
        throw new AssertionError(`toThrowErrorMatchingSnapshot() requires snapshot context`);
      }
      let threw = false;
      let err;
      try {
        received();
      } catch (e) {
        threw = true;
        err = e;
      }
      if (!threw) {
        if (onAssertion) onAssertion();
        throw new AssertionError(`Expected function to throw for toThrowErrorMatchingSnapshot()`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      const expectedSnap = snapshotContext.nextSnapshot(hint);
      const pass = expectedSnap !== undefined && matchesVitestSnapshot(msg, expectedSnap);
      if (!pass && snapshotContext.updateSnapshots && typeof snapshotContext.writeSnapshot === 'function') {
        if (onAssertion) onAssertion();
        snapshotContext.writeSnapshot(snapshotContext.lastKey, prettyFormatSnapshot(msg));
        return;
      }
      if (expectedSnap === undefined) {
        if (onAssertion) onAssertion();
        throw new AssertionError(`Snapshot "${snapshotContext.lastKey}" not found in .snap file (run with -u to write)`, {
          operator: 'toThrowErrorMatchingSnapshot',
        });
      }
      assertCond(pass, `Thrown error snapshot "${snapshotContext.lastKey}" did not match`, {
        actual: msg,
        expected: expectedSnap,
        operator: 'toThrowErrorMatchingSnapshot',
      });
    },
    toThrowErrorMatchingInlineSnapshot(expectedSnap) {
      if (typeof received !== 'function') {
        throw new AssertionError(`Expected a function for toThrowErrorMatchingInlineSnapshot()`);
      }
      let threw = false;
      let err;
      try {
        received();
      } catch (e) {
        threw = true;
        err = e;
      }
      if (!threw) {
        assertCond(false, `Expected function to throw matching snapshot ${expectedSnap}`);
        return;
      }
      const msg = err?.message || String(err);
      const snapStr = String(expectedSnap).trim().replace(/^\[Error:\s*([\s\S]*)\]$/, '$1').replace(/^['"`]|['"`]$/g, '');
      assertCond(msg.includes(snapStr) || `[${err?.name || 'Error'}: ${msg}]` === String(expectedSnap).trim(), `Expected error "${msg}" to match snapshot ${expectedSnap}`, {
        actual: msg,
        expected: expectedSnap,
      });
    },
    // Built-in DOM & React Testing Library convenience matchers (zero extra deps!)
    toBeInTheDocument() {
      const pass = Boolean(
        received &&
          typeof received === 'object' &&
          (received.isConnected === true ||
            (received.ownerDocument && typeof received.ownerDocument.contains === 'function' && received.ownerDocument.contains(received)))
      );
      assertCond(pass, `Expected element to be in the document`, {
        actual: received,
        operator: 'toBeInTheDocument',
      });
    },
    toHaveTextContent(expectedText) {
      const actualText =
        received && typeof received === 'object' && 'textContent' in received
          ? String(received.textContent ?? '').replace(/\s+/g, ' ').trim()
          : '';
      const pass = util.types.isRegExp(expectedText)
        ? expectedText.test(actualText)
        : actualText.includes(String(expectedText));
      assertCond(pass, `Expected element text "${actualText}" to match ${fmt(expectedText)}`, {
        actual: actualText,
        expected: expectedText,
        operator: 'toHaveTextContent',
      });
    },
    toHaveAttribute(attrName, expectedVal) {
      const hasAttr = Boolean(
        received && typeof received.hasAttribute === 'function' && received.hasAttribute(attrName)
      );
      if (arguments.length === 1) {
        assertCond(hasAttr, `Expected element to have attribute "${attrName}"`, {
          actual: hasAttr,
          expected: attrName,
          operator: 'toHaveAttribute',
        });
        return;
      }
      const actualVal = hasAttr && typeof received.getAttribute === 'function' ? received.getAttribute(attrName) : null;
      const pass = hasAttr && (util.types.isRegExp(expectedVal) ? expectedVal.test(String(actualVal)) : actualVal === String(expectedVal));
      assertCond(pass, `Expected attribute "${attrName}" to equal ${fmt(expectedVal)}, received ${fmt(actualVal)}`, {
        actual: actualVal,
        expected: expectedVal,
        operator: 'toHaveAttribute',
      });
    },
    toHaveValue(expectedVal) {
      const actualVal = received && typeof received === 'object' ? received.value : undefined;
      assertCond(deepEqual(actualVal, expectedVal, false), `Expected element value ${fmt(actualVal)} to equal ${fmt(expectedVal)}`, {
        actual: actualVal,
        expected: expectedVal,
        operator: 'toHaveValue',
      });
    },
    toBeDisabled() {
      const pass = Boolean(
        received &&
          typeof received === 'object' &&
          (received.disabled === true ||
            (typeof received.hasAttribute === 'function' && received.hasAttribute('disabled')) ||
            (typeof received.getAttribute === 'function' && received.getAttribute('aria-disabled') === 'true'))
      );
      assertCond(pass, `Expected element to be disabled`, {
        actual: received,
        operator: 'toBeDisabled',
      });
    },
    toBeEnabled() {
      const disabled = Boolean(
        received &&
          typeof received === 'object' &&
          (received.disabled === true ||
            (typeof received.hasAttribute === 'function' && received.hasAttribute('disabled')) ||
            (typeof received.getAttribute === 'function' && received.getAttribute('aria-disabled') === 'true'))
      );
      assertCond(Boolean(received) && !disabled, `Expected element to be enabled`, {
        actual: received,
        operator: 'toBeEnabled',
      });
    },
    toBeVisible() {
      const inDoc = Boolean(received && received.isConnected !== false);
      const hiddenAttr = Boolean(received && (received.hidden === true || received.getAttribute?.('hidden') !== null && received.hasAttribute?.('hidden')));
      const displayNone = received?.style?.display === 'none' || received?.style?.visibility === 'hidden';
      const pass = Boolean(received && inDoc && !hiddenAttr && !displayNone);
      assertCond(pass, `Expected element to be visible`, {
        actual: received,
        operator: 'toBeVisible',
      });
    },
    toHaveClass(...classNames) {
      const expected = classNames.flatMap((c) => String(c).trim().split(/\s+/).filter(Boolean));
      const classList = received?.classList;
      const classStr = String(received?.className || '');
      const tokens = classList ? Array.from(classList) : classStr.trim().split(/\s+/).filter(Boolean);
      const pass = expected.every((cls) => tokens.includes(cls));
      assertCond(pass, `Expected element classes [${tokens.join(', ')}] to include [${expected.join(', ')}]`, {
        actual: tokens,
        expected,
        operator: 'toHaveClass',
      });
    },
    // Built-in EdgeNetwork API call spy assertion
    toHaveFetched(matcher, opts = {}) {
      if (!received || typeof received.callsFor !== 'function') {
        throw new AssertionError(`toHaveFetched() expects an EdgeNetwork instance (e.g. expect(t.fetch).toHaveFetched('/api/...'))`);
      }
      const matched = received.callsFor(matcher, opts?.method || null);
      let pass = matched.length > 0;
      if (pass && opts?.times !== undefined) {
        pass = matched.length === opts.times;
      }
      if (pass && opts?.status !== undefined) {
        pass = matched.some((c) => c.status === opts.status);
      }
      if (pass && opts?.body !== undefined) {
        pass = matched.some((c) => deepEqual(c.body, opts.body, false));
      }
      assertCond(
        pass,
        `Expected fetch to have called ${fmt(matcher)}${opts?.method ? ` (${opts.method})` : ''}, recorded ${matched.length} matching call(s)`,
        {
          actual: matched.map((c) => ({ method: c.method, pathname: c.pathname, status: c.status, body: c.body })),
          expected: { matcher, ...opts },
          operator: 'toHaveFetched',
        }
      );
    },
  };

  Object.defineProperty(matchers, 'not', {
    get() {
      return makeMatchers(received, !isNot, customMatchers, snapshotContext, customTesters, onAssertion);
    },
    configurable: true,
  });

  Object.defineProperty(matchers, 'resolves', {
    get() {
      return createAsyncProxy(received, 'resolves', isNot, {
        customMatchers,
        snapshotContext,
        customTesters,
        onAssertion,
      });
    },
    configurable: true,
  });

  Object.defineProperty(matchers, 'rejects', {
    get() {
      return createAsyncProxy(received, 'rejects', isNot, {
        customMatchers,
        snapshotContext,
        customTesters,
        onAssertion,
      });
    },
    configurable: true,
  });

  if (customMatchers) {
    attachCustomMatchers(matchers, received, isNot, customMatchers, onAssertion);
  }

  return matchers;
}

function createAsyncProxy(
  promiseOrVal,
  mode,
  isNot,
  { customMatchers = null, snapshotContext = null, customTesters = null, onAssertion = null } = {}
) {
  const resolveTarget = () => {
    if (typeof promiseOrVal === 'function') {
      try {
        return Promise.resolve(promiseOrVal());
      } catch (syncErr) {
        return Promise.reject(syncErr);
      }
    }
    return Promise.resolve(promiseOrVal);
  };

  const build = (negated) =>
    new Proxy(
      {},
      {
        get(_, prop) {
          if (prop === 'not') return build(!negated);
          const isThrowProp = prop === 'toThrow' || prop === 'toThrowError';
          return async (...args) => {
            if (mode === 'resolves') {
              let resolved;
              try {
                resolved = await resolveTarget();
              } catch (err) {
                if (onAssertion) onAssertion();
                throw new AssertionError(`Expected promise to resolve, but it rejected with ${fmt(err)}`, {
                  actual: err,
                  operator: 'resolves',
                });
              }
              if (isThrowProp && negated && typeof resolved !== 'function') {
                // `expect(promise).resolves.not.toThrowError()` succeeds when promise resolved cleanly
                if (onAssertion) onAssertion();
                return;
              }
              const inner = makeMatchers(resolved, negated, customMatchers, snapshotContext, customTesters, onAssertion);
              if (typeof inner[prop] !== 'function') {
                throw new TypeError(`Unknown matcher "${String(prop)}" on expect(...).resolves`);
              }
              return inner[prop](...args);
            }

            // rejects: promise MUST reject (even when `.rejects.not.<matcher>` is used; negation applies to inner matcher)
            let rejected = false;
            let err;
            try {
              const val = await resolveTarget();
              if (onAssertion) onAssertion();
              throw new AssertionError(`Expected promise to reject, but it resolved with ${fmt(val)}`, {
                actual: val,
                operator: 'rejects',
              });
            } catch (e) {
              if (e instanceof AssertionError && e.operator === 'rejects') throw e;
              rejected = true;
              err = e;
            }

            if (!rejected) {
              if (onAssertion) onAssertion();
              throw new AssertionError(`Expected promise to reject, but it resolved`, { operator: 'rejects' });
            }
            if (isThrowProp) {
              if (onAssertion) onAssertion();
              const expected = args[0];
              const pass = matchError(err, expected);
              const ok = negated ? !pass : pass;
              if (!ok) {
                throw new AssertionError(
                  `Expected rejection ${fmt(err?.message || err)} to match ${fmt(expected)}`,
                  { actual: err, expected, operator: 'rejects.toThrow' }
                );
              }
              return;
            }
            const inner = makeMatchers(err, negated, customMatchers, snapshotContext, customTesters, onAssertion);
            if (typeof inner[prop] !== 'function') {
              throw new TypeError(`Unknown matcher "${String(prop)}" on expect(...).rejects`);
            }
            return inner[prop](...args);
          };
        },
      }
    );
  return build(isNot);
}

function matchError(err, expected) {
  if (expected === undefined) return true;
  const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
  if (typeof expected === 'string') return msg.includes(expected) || err?.code === expected;
  if (util.types.isRegExp(expected)) return expected.test(msg);
  if (typeof expected === 'function') {
    return err instanceof expected || err?.name === expected.name || err?.constructor?.name === expected.name;
  }
  if (expected && typeof expected === 'object') {
    return matchesSubset(err, expected);
  }
  return false;
}

function getMockCalls(fn) {
  if (!fn || !fn._isEdgeMock) {
    throw new AssertionError(`Expected an edge-test mock/spy function, received ${fmt(fn)}`);
  }
  return fn.mock.calls;
}

function attachCustomMatchers(matchers, received, isNot, customMatchers, onAssertion = null) {
  for (const [name, fn] of Object.entries(customMatchers)) {
    matchers[name] = function (...args) {
      if (onAssertion) onAssertion();
      const ctx = {
        isNot,
        equals: (a, b) => deepEqual(a, b, false),
        utils: {
          printExpected: fmt,
          printReceived: fmt,
          matcherHint: (mName, recv = 'received', exp = 'expected') => `expect(${recv}).${mName}(${exp})`,
          EXPECTED_COLOR: (s) => String(s),
          RECEIVED_COLOR: (s) => String(s),
          DIM_COLOR: (s) => String(s),
          stringify: fmt,
          diff: (a, b) => `Expected: ${fmt(a)}\nReceived: ${fmt(b)}`,
        },
      };
      const res = fn.call(ctx, received, ...args);
      const ok = isNot ? !res.pass : res.pass;
      if (!ok) {
        const msg = typeof res.message === 'function' ? res.message() : String(res.message || `Custom matcher ${name} failed`);
        throw new AssertionError(msg, { actual: received, operator: name });
      }
    };
  }
  return matchers;
}

export function createExpect(
  snapshotContext = null,
  { onAssertion = null, onExpectAssertions = null, onHasAssertions = null } = {}
) {
  const customMatchers = Object.create(null);
  const customTesters = [];

  function scopedExpect(received) {
    return makeMatchers(received, false, customMatchers, snapshotContext, customTesters, onAssertion);
  }

  scopedExpect.extend = (defs) => {
    if (defs && typeof defs === 'object') {
      Object.assign(customMatchers, defs);
    }
  };
  scopedExpect.addEqualityTesters = (testers) => {
    if (Array.isArray(testers)) {
      for (const fn of testers) {
        if (typeof fn === 'function') customTesters.push(fn);
      }
    }
  };
  scopedExpect.assertions = (n) => {
    if (onExpectAssertions) onExpectAssertions(Number(n));
  };
  scopedExpect.hasAssertions = () => {
    if (onHasAssertions) onHasAssertions();
  };
  scopedExpect.any = expect.any;
  scopedExpect.anything = expect.anything;
  scopedExpect.toBeOneOf = expect.toBeOneOf;
  scopedExpect.toSatisfy = expect.toSatisfy;
  scopedExpect.stringContaining = expect.stringContaining;
  scopedExpect.stringMatching = expect.stringMatching;
  scopedExpect.objectContaining = expect.objectContaining;
  scopedExpect.arrayContaining = expect.arrayContaining;

  return scopedExpect;
}

export function createAssert({ onAssertion = null } = {}) {
  const check = (cond, msg, extra = {}) => {
    if (onAssertion) onAssertion();
    if (!cond) throw new AssertionError(msg, extra);
  };

  function assert(val, msg) {
    check(Boolean(val), msg || `Expected ${fmt(val)} to be truthy`, { actual: val, operator: 'assert' });
  }
  assert.ok = assert;
  assert.isOk = assert;
  assert.isNotOk = (val, msg) => check(!val, msg || `Expected ${fmt(val)} to be falsy`, { actual: val });
  assert.fail = (actual, expected, msg) => {
    if (arguments.length <= 1) throw new AssertionError(actual || 'Assertion failed');
    throw new AssertionError(msg || `Expected ${fmt(actual)} to equal ${fmt(expected)}`, { actual, expected });
  };
  assert.equal = (a, b, msg) => check(a == b, msg || `Expected ${fmt(a)} == ${fmt(b)}`, { actual: a, expected: b });
  assert.notEqual = (a, b, msg) => check(a != b, msg || `Expected ${fmt(a)} != ${fmt(b)}`, { actual: a, expected: b });
  assert.strictEqual = (a, b, msg) =>
    check(Object.is(a, b) || a === b, msg || `Expected ${fmt(a)} === ${fmt(b)}`, { actual: a, expected: b });
  assert.notStrictEqual = (a, b, msg) =>
    check(!(Object.is(a, b) || a === b), msg || `Expected ${fmt(a)} !== ${fmt(b)}`, { actual: a, expected: b });
  assert.deepEqual = (a, b, msg) =>
    check(deepEqual(a, b, false), msg || `Expected ${fmt(a)} to deeply equal ${fmt(b)}`, { actual: a, expected: b });
  assert.notDeepEqual = (a, b, msg) =>
    check(!deepEqual(a, b, false), msg || `Expected ${fmt(a)} not to deeply equal ${fmt(b)}`, { actual: a, expected: b });
  assert.deepStrictEqual = (a, b, msg) =>
    check(deepEqual(a, b, true), msg || `Expected ${fmt(a)} to strictly deeply equal ${fmt(b)}`, { actual: a, expected: b });
  assert.notDeepStrictEqual = (a, b, msg) =>
    check(!deepEqual(a, b, true), msg || `Expected ${fmt(a)} not to strictly deeply equal ${fmt(b)}`, { actual: a, expected: b });
  assert.isTrue = (v, msg) => check(v === true, msg || `Expected ${fmt(v)} to be true`, { actual: v, expected: true });
  assert.isNotTrue = (v, msg) => check(v !== true, msg || `Expected ${fmt(v)} not to be true`, { actual: v });
  assert.isFalse = (v, msg) => check(v === false, msg || `Expected ${fmt(v)} to be false`, { actual: v, expected: false });
  assert.isNotFalse = (v, msg) => check(v !== false, msg || `Expected ${fmt(v)} not to be false`, { actual: v });
  assert.isNull = (v, msg) => check(v === null, msg || `Expected ${fmt(v)} to be null`, { actual: v, expected: null });
  assert.isNotNull = (v, msg) => check(v !== null, msg || `Expected ${fmt(v)} not to be null`, { actual: v });
  assert.isUndefined = (v, msg) => check(v === undefined, msg || `Expected ${fmt(v)} to be undefined`, { actual: v });
  assert.isDefined = (v, msg) => check(v !== undefined, msg || `Expected value to be defined`, { actual: v });
  assert.isNaN = (v, msg) => check(Number.isNaN(v), msg || `Expected ${fmt(v)} to be NaN`, { actual: v });
  assert.isNotNaN = (v, msg) => check(!Number.isNaN(v), msg || `Expected ${fmt(v)} not to be NaN`, { actual: v });
  assert.isNumber = (v, msg) => check(typeof v === 'number', msg || `Expected ${fmt(v)} to be a number`);
  assert.isString = (v, msg) => check(typeof v === 'string', msg || `Expected ${fmt(v)} to be a string`);
  assert.isBoolean = (v, msg) => check(typeof v === 'boolean', msg || `Expected ${fmt(v)} to be a boolean`);
  assert.isFunction = (v, msg) => check(typeof v === 'function', msg || `Expected ${fmt(v)} to be a function`);
  assert.isArray = (v, msg) => check(Array.isArray(v), msg || `Expected ${fmt(v)} to be an array`);
  assert.isObject = (v, msg) => check(v !== null && typeof v === 'object' && !Array.isArray(v), msg || `Expected ${fmt(v)} to be an object`);
  assert.isAbove = (a, b, msg) => check(a > b, msg || `Expected ${fmt(a)} > ${fmt(b)}`);
  assert.isAtLeast = (a, b, msg) => check(a >= b, msg || `Expected ${fmt(a)} >= ${fmt(b)}`);
  assert.isBelow = (a, b, msg) => check(a < b, msg || `Expected ${fmt(a)} < ${fmt(b)}`);
  assert.isAtMost = (a, b, msg) => check(a <= b, msg || `Expected ${fmt(a)} <= ${fmt(b)}`);
  assert.closeTo = (a, b, delta, msg) => check(Math.abs(a - b) <= delta, msg || `Expected ${fmt(a)} to be close to ${fmt(b)} +/- ${delta}`);
  assert.lengthOf = (v, len, msg) => {
    const actual = v?.length ?? v?.size;
    check(actual === len, msg || `Expected length ${len}, got ${actual}`, { actual, expected: len });
  };
  assert.include = (haystack, needle, msg) => {
    let ok = false;
    if (typeof haystack === 'string') ok = haystack.includes(String(needle));
    else if (Array.isArray(haystack)) ok = haystack.includes(needle);
    else if (util.types.isSet(haystack)) ok = haystack.has(needle);
    else if (haystack && typeof haystack === 'object') ok = matchesSubset(haystack, needle);
    check(ok, msg || `Expected ${fmt(haystack)} to include ${fmt(needle)}`);
  };
  assert.notInclude = (haystack, needle, msg) => {
    let ok = false;
    if (typeof haystack === 'string') ok = haystack.includes(String(needle));
    else if (Array.isArray(haystack)) ok = haystack.includes(needle);
    else if (util.types.isSet(haystack)) ok = haystack.has(needle);
    else if (haystack && typeof haystack === 'object') ok = matchesSubset(haystack, needle);
    check(!ok, msg || `Expected ${fmt(haystack)} not to include ${fmt(needle)}`);
  };
  assert.match = (str, re, msg) => check(re.test(String(str)), msg || `Expected ${fmt(str)} to match ${fmt(re)}`);
  assert.notMatch = (str, re, msg) => check(!re.test(String(str)), msg || `Expected ${fmt(str)} not to match ${fmt(re)}`);
  assert.property = (obj, prop, msg) => check(obj != null && prop in Object(obj), msg || `Expected ${fmt(obj)} to have property ${prop}`);
  assert.notProperty = (obj, prop, msg) => check(obj == null || !(prop in Object(obj)), msg || `Expected ${fmt(obj)} not to have property ${prop}`);
  assert.instanceOf = (val, ctor, msg) => {
    const ok = val != null && (val instanceof ctor || val.constructor?.name === ctor?.name || (ctor?.name === 'Error' && util.types.isNativeError(val)));
    check(ok, msg || `Expected ${fmt(val)} to be instance of ${ctor?.name || ctor}`);
  };
  assert.throws = (fn, errLike, errMsgMatcher, msg) => {
    let threw = false;
    let err;
    try {
      fn();
    } catch (e) {
      threw = true;
      err = e;
    }
    check(threw, msg || `Expected function to throw`);
    if (errLike !== undefined && errLike !== null) {
      check(matchError(err, errLike), msg || `Expected thrown error ${fmt(err?.message || err)} to match ${fmt(errLike)}`);
    }
    if (errMsgMatcher !== undefined && errMsgMatcher !== null) {
      check(matchError(err, errMsgMatcher), msg || `Expected thrown error ${fmt(err?.message || err)} to match ${fmt(errMsgMatcher)}`);
    }
  };
  assert.doesNotThrow = (fn, msg) => {
    try {
      fn();
    } catch (e) {
      throw new AssertionError(msg || `Expected function not to throw, got ${fmt(e?.message || e)}`, { actual: e });
    }
  };
  assert.sameMembers = (a, b, msg) => {
    const ok = Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));
    check(ok, msg || `Expected ${fmt(a)} to have same members as ${fmt(b)}`);
  };
  assert.sameDeepMembers = (a, b, msg) => {
    const ok = Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x) => b.some((y) => deepEqual(x, y, false)));
    check(ok, msg || `Expected ${fmt(a)} to have same deep members as ${fmt(b)}`);
  };
  return assert;
}

export function expect(received) {
  return makeMatchers(received, false, null);
}

expect.extend = () => {};
expect.addEqualityTesters = () => {};
expect.assertions = () => {};
expect.hasAssertions = () => {};

expect.any = (ctor) => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    if (ctor === Function || ctor?.name === 'Function') return typeof actual === 'function';
    if (ctor === String || ctor?.name === 'String') return typeof actual === 'string';
    if (ctor === Number || ctor?.name === 'Number') return typeof actual === 'number';
    if (ctor === Boolean || ctor?.name === 'Boolean') return typeof actual === 'boolean';
    if (ctor === BigInt || ctor?.name === 'BigInt') return typeof actual === 'bigint';
    if (ctor === Symbol || ctor?.name === 'Symbol') return typeof actual === 'symbol';
    if (ctor === Array || ctor?.name === 'Array') return Array.isArray(actual);
    if (ctor === Object || ctor?.name === 'Object') return actual !== null && typeof actual === 'object';
    if (ctor === Date || ctor?.name === 'Date') return util.types.isDate(actual);
    if (ctor === RegExp || ctor?.name === 'RegExp') return util.types.isRegExp(actual);
    if (ctor === Map || ctor?.name === 'Map') return util.types.isMap(actual);
    if (ctor === Set || ctor?.name === 'Set') return util.types.isSet(actual);
    if (ctor === Error || ctor?.name === 'Error') return util.types.isNativeError(actual);
    if (actual == null) return false;
    return (typeof ctor === 'function' && actual instanceof ctor) || actual.constructor?.name === ctor?.name;
  },
});

expect.anything = () => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    return actual !== null && actual !== undefined;
  },
});

expect.toBeOneOf = (candidates) => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    return Array.isArray(candidates) && candidates.some((c) => deepEqual(actual, c, false));
  },
});

expect.toSatisfy = (predicate) => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    return typeof predicate === 'function' && Boolean(predicate(actual));
  },
});

expect.stringContaining = (str) => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    return typeof actual === 'string' && actual.includes(String(str));
  },
});

expect.stringMatching = (pattern) => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    if (typeof actual !== 'string') return false;
    return util.types.isRegExp(pattern) ? pattern.test(actual) : actual.includes(String(pattern));
  },
});

expect.objectContaining = (subset) => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    return matchesSubset(actual, subset);
  },
});

expect.arrayContaining = (subset) => ({
  [ASYMMETRIC_SYM]: true,
  asymmetricMatch(actual) {
    if (!Array.isArray(actual) || !Array.isArray(subset)) return false;
    return subset.every((item) => actual.some((el) => deepEqual(el, item, false)));
  },
});

