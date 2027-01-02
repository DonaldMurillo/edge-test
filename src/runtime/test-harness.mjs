import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import nodeAssert from 'node:assert';
import { ERROR_CODES } from '../protocol.mjs';
import { createExpect, createAssert, deepEqual, AssertionError } from './expect.mjs';

/**
 * In-Realm Test Harness supporting BOTH `edge:test` and `node:test` APIs:
 *   - describe / suite, test / it (.skip, .only, .todo, .concurrent)
 *   - before / beforeAll, after / afterAll, beforeEach, afterEach
 *   - Nested subtests (`await t.test('sub', ...)`)
 *   - Per-test active CPU budget (`process.threadCpuUsage`) & wall timeout enforcement
 *   - Transactional storage snapshot & rollback between tests (VFS, KV, Queue, Cache, Network, env)
 *   - Cloudflare ExecutionContext `t.ctx.waitUntil()` draining & leaked timer detection
 */
export class TestHarness {
  constructor({
    realm,
    mockRegistry,
    filePath,
    relPath,
    config,
    onTestEvent = null,
    onActiveFlags = null,
  }) {
    this.realm = realm;
    this.mockRegistry = mockRegistry;
    this.filePath = filePath;
    this.relPath = relPath;
    this.config = config;
    this.onTestEvent = onTestEvent;
    this.onActiveFlags = onActiveFlags;

    this.rootSuite = createSuiteNode('', null);
    this.currentSuite = this.rootSuite;
    this.hasOnly = false;
    this.nextTestIndex = 0;
  }

  getApi() {
    const harness = this;

    const registerSuite = (name, optsOrFn, maybeFn, mode = 'normal') => {
      let opts = {};
      let fn = optsOrFn;
      if (typeof optsOrFn === 'object' && optsOrFn !== null) {
        opts = optsOrFn;
        fn = maybeFn;
      }
      const suite = createSuiteNode(String(name), harness.currentSuite, {
        skip: mode === 'skip' || Boolean(opts.skip),
        only: mode === 'only' || Boolean(opts.only),
        todo: mode === 'todo' || Boolean(opts.todo),
      });
      if (suite.only) harness.hasOnly = true;
      harness.currentSuite.children.push(suite);

      if (typeof fn === 'function' && !suite.todo) {
        const prev = harness.currentSuite;
        harness.currentSuite = suite;
        try {
          fn();
        } finally {
          harness.currentSuite = prev;
        }
      }
    };

    const registerTest = (name, optsOrFn, maybeFn, mode = 'normal') => {
      let opts = {};
      let fn = optsOrFn;
      if (typeof optsOrFn === 'object' && optsOrFn !== null) {
        opts = optsOrFn;
        fn = maybeFn;
      }
      if (typeof fn !== 'function' && mode === 'normal') {
        mode = 'todo';
      }
      const node = {
        type: 'test',
        index: harness.nextTestIndex++,
        name: String(name),
        suite: harness.currentSuite,
        fn: typeof fn === 'function' ? fn : null,
        skip: mode === 'skip' || Boolean(opts.skip),
        only: mode === 'only' || Boolean(opts.only),
        todo: mode === 'todo' || Boolean(opts.todo),
        timeoutMs: opts.timeout ?? opts.timeoutMs ?? harness.config.timeoutMs,
        cpuLimitMs: opts.cpuLimitMs ?? harness.config.cpuLimitMs,
      };
      if (node.only) harness.hasOnly = true;
      harness.currentSuite.children.push(node);
    };

    const formatEachTitle = (template, row, idx) => {
      const args = Array.isArray(row) ? row : [row];
      let argIdx = 0;
      let out = String(template).replace(/%[sdfijop%]/g, (tok) => {
        if (tok === '%%') return '%';
        if (tok === '%#') return String(idx);
        const val = args[argIdx++];
        if (tok === '%j' || tok === '%o') {
          try { return JSON.stringify(val); } catch { return String(val); }
        }
        return String(val);
      });
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        out = out.replace(/\$([A-Za-z0-9_$.]+)/g, (_, keyPath) => {
          const val = keyPath.split('.').reduce((acc, k) => (acc != null ? acc[k] : undefined), row);
          return val !== undefined ? String(val) : `$${keyPath}`;
        });
      }
      return out.replace(/%#/g, String(idx));
    };

    const makeEach = (registerFn) => (cases) => (name, fn, timeout) => {
      const list = Array.isArray(cases) ? cases : Array.from(cases);
      // Vitest treats an array in a mixed table as a single value.
      const tuples = list.every(Array.isArray);
      list.forEach((row, idx) => {
        const title = formatEachTitle(name, row, idx);
        const callArgs = tuples ? row : [row];
        const wrapped = () => fn(...callArgs);
        if (timeout !== undefined) registerFn(title, { timeout }, wrapped);
        else registerFn(title, wrapped);
      });
    };

    const makeFor = (registerFn) => (cases) => (name, optsOrFn, maybeFn) => {
      const hasOpts = typeof optsOrFn === 'object' && optsOrFn !== null;
      const opts = hasOpts ? optsOrFn : null;
      const fn = hasOpts ? maybeFn : optsOrFn;
      const list = Array.isArray(cases) ? cases : Array.from(cases);
      list.forEach((row, idx) => {
        const title = formatEachTitle(name, row, idx);
        const wrapped = (tCtx) => fn(row, tCtx);
        if (opts) registerFn(title, opts, wrapped);
        else registerFn(title, wrapped);
      });
    };

    const describe = Object.assign(
      (name, a, b) => registerSuite(name, a, b, 'normal'),
      {
        skip: (name, a, b) => registerSuite(name, a, b, 'skip'),
        only: (name, a, b) => registerSuite(name, a, b, 'only'),
        todo: (name, a, b) => registerSuite(name, a, b, 'todo'),
        skipIf: (cond) => (cond ? describe.skip : describe),
        runIf: (cond) => (cond ? describe : describe.skip),
        each: makeEach((n, a, b) => registerSuite(n, a, b, 'normal')),
        for: makeFor((n, a, b) => registerSuite(n, a, b, 'normal')),
      }
    );

    const test = Object.assign(
      (name, a, b) => registerTest(name, a, b, 'normal'),
      {
        skip: (name, a, b) => registerTest(name, a, b, 'skip'),
        only: (name, a, b) => registerTest(name, a, b, 'only'),
        todo: (name, a, b) => registerTest(name, a, b, 'todo'),
        concurrent: (name, a, b) => registerTest(name, a, b, 'normal'),
        skipIf: (cond) => (cond ? test.skip : test),
        runIf: (cond) => (cond ? test : test.skip),
        each: makeEach((n, a, b) => registerTest(n, a, b, 'normal')),
        for: makeFor((n, a, b) => registerTest(n, a, b, 'normal')),
        // node:test compatibility properties directly on default export
        describe,
        suite: describe,
        it: null, // populated below
        before: (fn) => harness.currentSuite.beforeAll.push(fn),
        after: (fn) => harness.currentSuite.afterAll.push(fn),
        beforeAll: (fn) => harness.currentSuite.beforeAll.push(fn),
        afterAll: (fn) => harness.currentSuite.afterAll.push(fn),
        beforeEach: (fn) => harness.currentSuite.beforeEach.push(fn),
        afterEach: (fn) => harness.currentSuite.afterEach.push(fn),
        mock: harness.mockRegistry,
      }
    );
    test.it = test;
    test.test = test;

    const stubbedGlobals = new Map();
    const stubGlobal = (name, value) => {
      if (!stubbedGlobals.has(name)) {
        const hadOwn = Object.prototype.hasOwnProperty.call(harness.realm.context, name);
        stubbedGlobals.set(name, { hadOwn, value: harness.realm.context[name] });
      }
      harness.realm.context[name] = value;
    };
    const unstubAllGlobals = () => {
      for (const [name, orig] of stubbedGlobals) {
        if (orig.hadOwn) harness.realm.context[name] = orig.value;
        else delete harness.realm.context[name];
      }
      stubbedGlobals.clear();
    };
    harness._unstubAllGlobals = unstubAllGlobals;

    const stubbedEnvs = new Map();
    const stubEnv = (name, value) => {
      const envObj = harness.realm.processShim.env;
      if (!stubbedEnvs.has(name)) {
        const hadOwn = Object.prototype.hasOwnProperty.call(envObj, name);
        stubbedEnvs.set(name, { hadOwn, value: envObj[name] });
      }
      if (value === undefined) delete envObj[name];
      else envObj[name] = String(value);
    };
    const unstubAllEnvs = () => {
      const envObj = harness.realm.processShim.env;
      for (const [name, orig] of stubbedEnvs) {
        if (orig.hadOwn) envObj[name] = orig.value;
        else delete envObj[name];
      }
      stubbedEnvs.clear();
    };

    const noopTypeProxy = new Proxy(function () {}, {
      get(_, prop) {
        if (prop === 'then') return undefined;
        return noopTypeProxy;
      },
      apply() {
        return noopTypeProxy;
      },
    });
    const expectTypeOf = () => noopTypeProxy;

    const onTestFinished = (cb) => {
      if (typeof cb === 'function' && harness._currentFinishHooks) {
        harness._currentFinishHooks.push(cb);
      }
    };

    let loadedSnaps = null;
    let snapDirty = false;
    const snapPath = harness.filePath
      ? path.join(path.dirname(harness.filePath), '__snapshots__', `${path.basename(harness.filePath)}.snap`)
      : null;

    const ensureSnapshotsLoaded = () => {
      if (loadedSnaps !== null) return loadedSnaps;
      loadedSnaps = Object.create(null);
      if (snapPath && fs.existsSync(snapPath)) {
        try {
          const code = fs.readFileSync(snapPath, 'utf8');
          const snapExports = Object.create(null);
          vm.runInNewContext(code, { exports: snapExports }, { filename: snapPath });
          loadedSnaps = snapExports;
        } catch {
          // ignore unreadable snapshot file
        }
      }
      return loadedSnaps;
    };

    const escapeSnapTemplate = (str) =>
      String(str).replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');

    const snapshotContext = {
      lastKey: '',
      updateSnapshots: Boolean(harness.config?.updateSnapshots),
      nextSnapshot(hint) {
        const snaps = ensureSnapshotsLoaded();
        const base = harness._currentTestFullName || '';
        const counterKey = hint ? `${base}: ${hint}` : base;
        const n = (harness._snapshotCounters.get(counterKey) || 0) + 1;
        harness._snapshotCounters.set(counterKey, n);
        const key = `${counterKey} ${n}`;
        this.lastKey = key;
        if (Object.prototype.hasOwnProperty.call(snaps, key)) {
          return snaps[key];
        }
        return undefined;
      },
      writeSnapshot(key, formatted) {
        const snaps = ensureSnapshotsLoaded();
        snaps[key] = `\n${formatted}\n`;
        snapDirty = true;
      },
    };
    harness._flushSnapshots = () => {
      if (!snapDirty || !snapPath || !loadedSnaps) return;
      try {
        fs.mkdirSync(path.dirname(snapPath), { recursive: true });
        const lines = ['// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html', ''];
        for (const key of Object.keys(loadedSnaps).sort()) {
          const val = loadedSnaps[key];
          lines.push(`exports[\`${escapeSnapTemplate(key)}\`] = \`${escapeSnapTemplate(val)}\`;`);
          lines.push('');
        }
        fs.writeFileSync(snapPath, lines.join('\n'), 'utf8');
        snapDirty = false;
      } catch {
        // ignore read-only snapshot directory
      }
    };
    harness._snapshotCounters = new Map();

    harness._assertionState = { count: 0, expected: null, requireAny: false };
    const scopedExpect = createExpect(snapshotContext, {
      onAssertion: () => {
        if (harness._assertionState) harness._assertionState.count += 1;
      },
      onExpectAssertions: (n) => {
        if (harness._assertionState) harness._assertionState.expected = n;
      },
      onHasAssertions: () => {
        if (harness._assertionState) harness._assertionState.requireAny = true;
      },
    });
    scopedExpect.getState = () => ({
      testPath: harness.filePath,
      currentTestName: harness._currentTestFullName || '',
      assertionCalls: harness._assertionState?.count || 0,
      expectedAssertionsNumber: harness._assertionState?.expected ?? null,
    });
    const scopedAssert = createAssert({
      onAssertion: () => {
        if (harness._assertionState) harness._assertionState.count += 1;
      },
    });
    const waitFor = async (callback, options = {}) => {
      const opts = typeof options === 'number' ? { timeout: options } : options || {};
      const timeout = opts.timeout ?? 1000;
      const interval = opts.interval ?? 25;
      const deadline = Date.now() + timeout;
      let lastErr;
      while (true) {
        try {
          return await callback();
        } catch (err) {
          lastErr = err;
          if (Date.now() >= deadline) throw lastErr;
          await new Promise((r) => setTimeout(r, interval));
        }
      }
    };
    const api = {
      test,
      it: test,
      describe,
      suite: describe,
      expect: scopedExpect,
      assert: scopedAssert,
      chai: { config: { truncateThreshold: 40, includeStack: false }, assert: scopedAssert },
      inject: (key) => harness.config.provide?.[key],
      expectTypeOf,
      onTestFinished,
      before: test.before,
      after: test.after,
      beforeAll: test.beforeAll,
      afterAll: test.afterAll,
      beforeEach: test.beforeEach,
      afterEach: test.afterEach,
      mock: harness.mockRegistry,
      vi: {
        fn: harness.mockRegistry.fn,
        spyOn: harness.mockRegistry.spyOn,
        mock: harness.mockRegistry.module,
        doMock: harness.mockRegistry.module,
        unmock: () => {},
        doUnmock: () => {},
        mocked: (fn) => fn,
        hoisted: (fn) => (typeof fn === 'function' ? fn() : fn),
        setConfig: () => {},
        setTimeout: () => {},
        clearAllMocks: harness.mockRegistry.clearAll,
        restoreAllMocks: harness.mockRegistry.restoreAll,
        resetAllMocks: harness.mockRegistry.resetAll,
        resetModules: () => harness.onResetModules?.(),
        requireActual: (spec) => harness.onRequireActual?.(spec),
        importActual: (spec) => harness.onImportActual?.(spec),
        isolateModules: (fn) => (harness.onIsolateModules ? harness.onIsolateModules(fn) : fn()),
        isolateModulesAsync: async (fn) =>
          harness.onIsolateModulesAsync ? harness.onIsolateModulesAsync(fn) : fn(),
        useFakeTimers: (ts) => {
          harness.realm.clock.install(ts);
          return api.vi;
        },
        useRealTimers: () => {
          harness.realm.clock.uninstall();
          return api.vi;
        },
        isFakeTimers: () => harness.realm.clock.isFake(),
        clearAllTimers: () => harness.realm.clock.clearAllTimers(),
        getRealSystemTime: () => Date.now(),
        advanceTimersByTime: (ms) => {
          harness.realm.clock.tick(ms);
          return api.vi;
        },
        advanceTimersByTimeAsync: (ms) => harness.realm.clock.tickAsync(ms),
        advanceTimersToNextTimer: (steps) => harness.realm.clock.advanceTimersToNextTimer(steps),
        advanceTimersToNextTimerAsync: async (steps) => {
          harness.realm.clock.advanceTimersToNextTimer(steps);
          await Promise.resolve();
        },
        runAllTimers: () => harness.realm.clock.runAll(),
        runAllTimersAsync: () => harness.realm.clock.runAllAsync(),
        runOnlyPendingTimers: () => harness.realm.clock.runOnlyPendingTimers(),
        runOnlyPendingTimersAsync: async () => {
          harness.realm.clock.runOnlyPendingTimers();
          await Promise.resolve();
        },
        getTimerCount: () => harness.realm.clock.getTimerCount(),
        setSystemTime: (ts) => harness.realm.clock.setSystemTime(ts),
        waitFor,
        stubGlobal,
        unstubAllGlobals,
        stubEnv,
        unstubAllEnvs,
      },
      edge: {
        env: harness.realm.bindings.env,
        ctx: harness.realm.ioContext.getExecutionContext(),
        clock: harness.realm.clock,
        vfs: harness.realm.vfs,
        fetch: harness.realm.network,
      },
      env: harness.realm.bindings.env,
      ctx: harness.realm.ioContext.getExecutionContext(),
      clock: harness.realm.clock,
      vfs: harness.realm.vfs,
      fetchMock: harness.realm.network,
    };

    return api;
  }

  /**
   * Collect flat metadata list of registered tests (used by `isolation: 'test'` per-test realm runner).
   */
  collectTests() {
    const out = [];
    const walk = (suite, prefix) => {
      const suitePath = suite.name ? (prefix ? `${prefix} > ${suite.name}` : suite.name) : prefix;
      for (const child of suite.children) {
        if (child.type === 'suite') {
          walk(child, suitePath);
        } else {
          const fullName = suitePath ? `${suitePath} > ${child.name}` : child.name;
          out.push({
            index: child.index,
            name: child.name,
            fullName,
            skip: child.skip,
            only: child.only,
            todo: child.todo,
          });
        }
      }
    };
    walk(this.rootSuite, '');
    return out;
  }

  /**
   * Execute collected suites & tests with per-test storage isolation,
   * active CPU accounting, wall timeouts, waitUntil draining, and leak detection.
   */
  async run({ grep = null, onlyIndex = null } = {}) {
    if (this.config?.forbidOnly && this.hasOnly) {
      const err = new Error(
        `ERR_EDGE_FORBID_ONLY: ".only" modifier found in "${this.relPath}" while forbidOnly/CI is enabled.`
      );
      err.code = 'ERR_EDGE_FORBID_ONLY';
      throw err;
    }

    const results = [];
    const grepRegex = grep ? (grep instanceof RegExp ? grep : new RegExp(grep, 'i')) : null;
    const baseSnapshot = this.config.isolatedStoragePerTest ? this.realm.snapshotStorage() : null;

    await this.#runSuite(this.rootSuite, '', [], [], {
      grepRegex,
      onlyIndex,
      baseSnapshot,
      results,
      parentSkipped: false,
      parentOnly: false,
    });

    if (typeof this._flushSnapshots === 'function') {
      this._flushSnapshots();
    }

    if (!grepRegex && onlyIndex === null && results.length === 0 && !this.config?.passWithNoTests) {
      const err = new Error(
        `ERR_EDGE_NO_TESTS: No tests found in "${this.relPath}". Pass --pass-with-no-tests to allow empty suites.`
      );
      err.code = 'ERR_EDGE_NO_TESTS';
      throw err;
    }

    return results;
  }

  async #runSuite(suite, prefix, inheritedBeforeEach, inheritedAfterEach, state) {
    const suitePath = suite.name ? (prefix ? `${prefix} > ${suite.name}` : suite.name) : prefix;
    const isSkipped = state.parentSkipped || suite.skip;
    const isOnlyScope = state.parentOnly || suite.only;
    const taskSuite = suite.name
      ? { name: suite.name, type: 'suite', suite: state.parentTaskSuite || null }
      : (state.parentTaskSuite || { name: this.relPath, type: 'suite', suite: null });

    // Determine whether this suite actually has runnable tests (avoids running hooks unnecessarily)
    const hasRunnable = this.#suiteHasRunnable(suite, suitePath, isSkipped, isOnlyScope, state);
    if (!hasRunnable && state.onlyIndex !== null) {
      return;
    }

    let beforeAllError = state.beforeAllError ?? null;
    if (hasRunnable && !isSkipped && !beforeAllError) {
      for (const hook of suite.beforeAll) {
        try {
          await this.#runWithTimeout(() => hook(), this.config.timeoutMs, 'beforeAll hook');
        } catch (err) {
          beforeAllError = err || new Error(`beforeAll rejected with ${String(err)}`);
          break;
        }
      }
    }

    const combinedBeforeEach = [...inheritedBeforeEach, ...suite.beforeEach];
    const combinedAfterEach = [...suite.afterEach, ...inheritedAfterEach];

    for (const child of suite.children) {
      if (child.type === 'suite') {
        await this.#runSuite(child, suitePath, combinedBeforeEach, combinedAfterEach, {
          ...state,
          parentSkipped: isSkipped,
          parentOnly: isOnlyScope,
          parentTaskSuite: taskSuite,
          beforeAllError,
        });
      } else {
        if (state.onlyIndex !== null && child.index !== state.onlyIndex) {
          continue;
        }
        const fullName = suitePath ? `${suitePath} > ${child.name}` : child.name;
        const result = await this.#runSingleTest(
          child,
          fullName,
          combinedBeforeEach,
          combinedAfterEach,
          {
            ...state,
            isSkipped: isSkipped || child.skip,
            isOnly: isOnlyScope || child.only,
            beforeAllError,
            taskSuite,
          }
        );
        if (result) {
          state.results.push(result);
          if (this.onTestEvent) this.onTestEvent(result);
        }
      }
    }

    if (hasRunnable && !isSkipped) {
      for (const hook of suite.afterAll) {
        try {
          await this.#runWithTimeout(() => hook(), this.config.timeoutMs, 'afterAll hook');
        } catch (err) {
          state.results.push({
            name: `${suitePath || this.relPath} (afterAll)`,
            fullName: `${suitePath || this.relPath} > afterAll`,
            status: 'failed',
            wallTimeUs: 0,
            cpuTimeUs: 0,
            error: serializeError(err),
            diagnostics: [],
            console: this.realm.consoleCapture.drain(),
            leakedHandles: null,
          });
        }
      }
    }
  }

  #suiteHasRunnable(suite, suitePath, parentSkipped, parentOnly, state) {
    for (const child of suite.children) {
      if (child.type === 'suite') {
        const subPath = suitePath ? `${suitePath} > ${child.name}` : child.name;
        if (this.#suiteHasRunnable(child, subPath, parentSkipped || child.skip, parentOnly || child.only, state)) {
          return true;
        }
      } else {
        if (state.onlyIndex !== null && child.index !== state.onlyIndex) continue;
        const fullName = suitePath ? `${suitePath} > ${child.name}` : child.name;
        if (state.grepRegex && !state.grepRegex.test(fullName)) continue;
        if (this.hasOnly && !(parentOnly || child.only)) continue;
        if (!parentSkipped && !child.skip && !child.todo) return true;
      }
    }
    return false;
  }

  async #runSingleTest(node, fullName, beforeEachHooks, afterEachHooks, ctx) {
    if (ctx.grepRegex && !ctx.grepRegex.test(fullName)) {
      return null;
    }

    if (node.todo) {
      return {
        name: node.name,
        fullName,
        status: 'todo',
        wallTimeUs: 0,
        cpuTimeUs: 0,
        error: null,
        diagnostics: [],
        console: [],
        leakedHandles: null,
      };
    }

    if (ctx.isSkipped || (this.hasOnly && !ctx.isOnly)) {
      return {
        name: node.name,
        fullName,
        status: 'skipped',
        wallTimeUs: 0,
        cpuTimeUs: 0,
        error: null,
        diagnostics: [],
        console: [],
        leakedHandles: null,
      };
    }

    if (ctx.beforeAllError) {
      return {
        name: node.name,
        fullName,
        status: 'failed',
        wallTimeUs: 0,
        cpuTimeUs: 0,
        error: serializeError(ctx.beforeAllError),
        diagnostics: [],
        console: this.realm.consoleCapture.drain(),
        leakedHandles: null,
      };
    }

    // Snapshot transactional storage right before each test if enabled
    const preTestSnap = ctx.baseSnapshot || (this.config.isolatedStoragePerTest ? this.realm.snapshotStorage() : null);

    const diagnostics = [];
    const subtests = [];
    const testAbort = new AbortController();

    const createNodeTestAssert = (onAssertion) => {
      const count = (fn) => (...args) => {
        onAssertion();
        return fn(...args);
      };
      const countAsync = (fn) => async (...args) => {
        onAssertion();
        return await fn(...args);
      };
      const deepCheck = (actual, expected, strict, negated, msg) => {
        onAssertion();
        const eq = deepEqual(actual, expected, strict);
        const pass = negated ? !eq : eq;
        if (!pass) {
          throw new AssertionError(
            msg ||
              `Expected values to ${negated ? 'not ' : ''}be ${strict ? 'strictly ' : ''}deep-equal`,
            { actual, expected, operator: negated ? 'notDeepStrictEqual' : 'deepStrictEqual' }
          );
        }
      };

      return {
        ok: count((v, msg) => nodeAssert.ok(v, msg)),
        strictEqual: count((a, b, msg) => nodeAssert.strictEqual(a, b, msg)),
        notStrictEqual: count((a, b, msg) => nodeAssert.notStrictEqual(a, b, msg)),
        equal: count((a, b, msg) => nodeAssert.equal(a, b, msg)),
        notEqual: count((a, b, msg) => nodeAssert.notEqual(a, b, msg)),
        deepStrictEqual: (a, b, msg) => deepCheck(a, b, true, false, msg),
        notDeepStrictEqual: (a, b, msg) => deepCheck(a, b, true, true, msg),
        deepEqual: (a, b, msg) => deepCheck(a, b, false, false, msg),
        notDeepEqual: (a, b, msg) => deepCheck(a, b, false, true, msg),
        ifError: count((v) => nodeAssert.ifError(v)),
        fail: count((msg) => nodeAssert.fail(msg)),
        throws: count((fn, err, msg) => nodeAssert.throws(fn, err, msg)),
        doesNotThrow: count((fn, err, msg) => nodeAssert.doesNotThrow(fn, err, msg)),
        rejects: countAsync((p, err, msg) => nodeAssert.rejects(p, err, msg)),
        doesNotReject: countAsync((p, err, msg) => nodeAssert.doesNotReject(p, err, msg)),
        match: count((str, re, msg) => nodeAssert.match(str, re, msg)),
        doesNotMatch: count((str, re, msg) => nodeAssert.doesNotMatch(str, re, msg)),
      };
    };

    const invokeTestFn = (fn, tObj) => {
      if (fn.length >= 2) {
        return new Promise((resolve, reject) => {
          let settled = false;
          const done = (err) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve();
          };
          try {
            const ret = fn(tObj, done);
            if (ret && typeof ret.then === 'function') {
              ret.then(() => { if (!settled) { settled = true; resolve(); } }, (e) => { if (!settled) { settled = true; reject(e); } });
            }
          } catch (err) {
            done(err);
          }
        });
      }
      return fn(tObj);
    };

    const makeMockWithTimers = () => {
      const clock = this.realm.clock;
      return Object.assign(Object.create(this.mockRegistry), {
        fn: this.mockRegistry.fn,
        spyOn: this.mockRegistry.spyOn,
        method: this.mockRegistry.method,
        module: this.mockRegistry.module,
        reset: this.mockRegistry.reset,
        restoreAll: this.mockRegistry.restoreAll,
        resetAll: this.mockRegistry.resetAll,
        timers: {
          enable: (opts) => clock.install(opts),
          tick: (ms) => clock.tick(ms),
          setTime: (ts) => clock.setSystemTime(ts),
          reset: () => clock.uninstall(),
        },
      });
    };

    const makeTestContext = (name, full, timeoutMs) => {
      let planned = null;
      let assertCount = 0;
      const localAfter = [];
      const localBeforeEach = [];
      const localAfterEach = [];
      let endResolve = null;

      const t = {
        name,
        fullName: full,
        task: {
          name,
          type: 'test',
          suite: ctx.taskSuite || null,
          file: { name: this.relPath },
        },
        signal: testAbort.signal,
        env: this.realm.bindings.env,
        ctx: this.realm.ioContext.getExecutionContext(),
        clock: this.realm.clock,
        vfs: this.realm.vfs,
        fetch: this.realm.network,
        mock: makeMockWithTimers(),
        assert: createNodeTestAssert(() => {
          assertCount += 1;
          if (this._assertionState) this._assertionState.count += 1;
        }),
        plan: (n) => {
          planned = Number(n);
        },
        after: (fn) => {
          if (typeof fn === 'function') localAfter.push(fn);
        },
        onTestFinished: (fn) => {
          if (typeof fn === 'function') localAfter.push(fn);
        },
        before: (fn) => {
          if (typeof fn === 'function') fn(t);
        },
        beforeEach: (fn) => {
          if (typeof fn === 'function') localBeforeEach.push(fn);
        },
        afterEach: (fn) => {
          if (typeof fn === 'function') localAfterEach.push(fn);
        },
        fail: (msg) => {
          throw new AssertionError(msg || 'Test failed via t.fail()');
        },
        end: () => {
          if (endResolve) endResolve();
        },
        diagnostic: (msg) => diagnostics.push(String(msg)),
        skip: () => {
          const e = new Error('__EDGE_TEST_SKIP__');
          e._edgeSkip = true;
          throw e;
        },
        test: async (subName, subOptsOrFn, maybeSubFn) => {
          let subOpts = {};
          let subFn = subOptsOrFn;
          if (typeof subOptsOrFn === 'object' && subOptsOrFn !== null) {
            subOpts = subOptsOrFn;
            subFn = maybeSubFn;
          }
          assertCount += 1;
          if (subOpts.skip || subOpts.todo || typeof subFn !== 'function') {
            subtests.push({
              name: String(subName),
              fullName: `${full} > ${subName}`,
              status: subOpts.todo ? 'todo' : 'skipped',
              wallTimeUs: 0,
            });
            return;
          }

          const subFull = `${full} > ${subName}`;
          const subStart = process.hrtime.bigint();
          const subTimeout = subOpts.timeout ?? timeoutMs;
          const subCtx = makeTestContext(String(subName), subFull, subTimeout);

          try {
            for (const bh of localBeforeEach) await bh(subCtx.t);
            await this.#runWithTimeout(() => invokeTestFn(subFn, subCtx.t), subTimeout, `subtest "${subFull}"`);
            subCtx.verifyPlan();
            subtests.push({
              name: String(subName),
              fullName: subFull,
              status: 'passed',
              wallTimeUs: Number(process.hrtime.bigint() - subStart) / 1000,
            });
          } catch (err) {
            if (err && err._edgeSkip) {
              subtests.push({
                name: String(subName),
                fullName: subFull,
                status: 'skipped',
                wallTimeUs: Number(process.hrtime.bigint() - subStart) / 1000,
              });
            } else {
              subtests.push({
                name: String(subName),
                fullName: subFull,
                status: 'failed',
                wallTimeUs: Number(process.hrtime.bigint() - subStart) / 1000,
                error: serializeError(err),
              });
              throw err;
            }
          } finally {
            await subCtx.runAfterHooks();
            for (const ah of localAfterEach) await ah(subCtx.t);
          }
        },
      };

      return {
        t,
        verifyPlan() {
          if (planned !== null && assertCount !== planned) {
            throw new AssertionError(
              `plan != count: planned ${planned} assertion(s)/subtest(s), got ${assertCount}`,
              { actual: assertCount, expected: planned, operator: 'plan' }
            );
          }
        },
        async runAfterHooks() {
          for (let i = localAfter.length - 1; i >= 0; i -= 1) {
            await localAfter[i](t);
          }
        },
      };
    };

    const rootCtx = makeTestContext(node.name, fullName, node.timeoutMs);
    const tContext = rootCtx.t;
    this._currentTestFullName = fullName;
    this._assertionState = { count: 0, expected: null, requireAny: false };
    if (this.realm.ioContext.onActivity) this.realm.ioContext.onActivity();
    const finishHooks = [];
    this._currentFinishHooks = finishHooks;
    const wallStartNs = process.hrtime.bigint();
    const cpuStart = process.threadCpuUsage();
    const wasFakeBeforeTest = this.realm.clock.isFake();
    let status = 'passed';
    let error = null;
    let leakedHandles = null;

    // Trap unhandled promise rejections & uncaught async errors during this test
    // so fire-and-forget broken async code or unawaited `expect(p).resolves...` NEVER false-passes!
    const unhandledRejections = new Map();
    const uncaughtErrors = [];
    const onUnhandledRejection = (reason, promise) => {
      unhandledRejections.set(promise, reason);
    };
    const onRejectionHandled = (promise) => {
      unhandledRejections.delete(promise);
    };
    const onUncaughtException = (err) => {
      uncaughtErrors.push(err);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    process.on('rejectionHandled', onRejectionHandled);
    process.on('uncaughtException', onUncaughtException);

    if (this.onActiveFlags) this.onActiveFlags(1);

    try {
      for (const hook of beforeEachHooks) {
        await this.#runWithTimeout(() => hook(tContext), node.timeoutMs, 'beforeEach hook');
      }

      await this.#runWithTimeout(
        () => invokeTestFn(node.fn, tContext),
        node.timeoutMs,
        `test "${fullName}"`,
        testAbort
      );

      // Cloudflare Workers ExecutionContext.waitUntil() draining
      const { errors: waitErrors } = await this.realm.ioContext.drainWaitUntil(Math.min(node.timeoutMs, 3000));
      if (waitErrors.length > 0) {
        throw waitErrors[0];
      }

      // Give Node one immediate check turn so unawaited rejected promises trigger `unhandledRejection`
      await new Promise((r) => setImmediate(r));

      if (uncaughtErrors.length > 0) {
        const ue = uncaughtErrors[0];
        const wrapped = ue instanceof Error ? ue : new Error(`Uncaught async error: ${String(ue)}`);
        if (!wrapped.code) wrapped.code = 'ERR_EDGE_UNCAUGHT_EXCEPTION';
        throw wrapped;
      }
      if (unhandledRejections.size > 0) {
        const reason = unhandledRejections.values().next().value;
        const wrapped =
          reason instanceof Error
            ? new Error(`Unhandled Promise Rejection during test: ${reason.message}`, { cause: reason })
            : new Error(`Unhandled Promise Rejection during test: ${String(reason)}`);
        wrapped.code = 'ERR_EDGE_UNHANDLED_REJECTION';
        if (reason instanceof Error && reason.stack) wrapped.stack = reason.stack;
        throw wrapped;
      }

      rootCtx.verifyPlan();

      // Enforce expect.assertions(n) and expect.hasAssertions()
      const aState = this._assertionState;
      if (aState) {
        if (aState.expected !== null && aState.count !== aState.expected) {
          throw new AssertionError(
            `Expected ${aState.expected} assertion${aState.expected === 1 ? '' : 's'} to be called, but received ${aState.count} assertion call${aState.count === 1 ? '' : 's'}.`,
            { actual: aState.count, expected: aState.expected, operator: 'expect.assertions' }
          );
        }
        if (aState.requireAny && aState.count === 0) {
          throw new AssertionError(
            `Expected at least one assertion to be called, but received none.`,
            { actual: 0, expected: '>= 1', operator: 'expect.hasAssertions' }
          );
        }
      }
    } catch (err) {
      if (err && err._edgeSkip) {
        status = 'skipped';
      } else {
        status = 'failed';
        error = serializeError(err);
      }
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      process.off('rejectionHandled', onRejectionHandled);
      process.off('uncaughtException', onUncaughtException);
      try {
        await this.#runWithTimeout(() => rootCtx.runAfterHooks(), node.timeoutMs, 't.after hook');
      } catch (afterErr) {
        if (status === 'passed') {
          status = 'failed';
          error = serializeError(afterErr);
        }
      }
      for (let i = finishHooks.length - 1; i >= 0; i -= 1) {
        try {
          await this.#runWithTimeout(() => finishHooks[i](tContext), node.timeoutMs, 'onTestFinished hook');
        } catch (finErr) {
          if (status === 'passed') {
            status = 'failed';
            error = serializeError(finErr);
          }
        }
      }
      this._currentFinishHooks = null;
      for (const hook of afterEachHooks) {
        try {
          await this.#runWithTimeout(() => hook(tContext), node.timeoutMs, 'afterEach hook');
        } catch (hookErr) {
          if (status === 'passed') {
            status = 'failed';
            error = serializeError(hookErr);
          }
        }
      }

      if (this.onActiveFlags) this.onActiveFlags(0);

      // Tear down leaked timers / intervals / abort controllers so tests never bleed handles.
      // Preserve fake timer mode when installed at suite/file level (beforeAll/top-level).
      if (!wasFakeBeforeTest) {
        this.realm.clock.uninstall();
      } else if (this.realm.clock.isFake()) {
        this.realm.clock.clearAllTimers();
      }
      leakedHandles = this.realm.ioContext.drainLeakedHandles();

      // Restore transactional storage snapshot between tests
      if (preTestSnap) {
        this.realm.restoreStorage(preTestSnap);
      }
    }

    const wallTimeUs = Number(process.hrtime.bigint() - wallStartNs) / 1000;
    const cpuDelta = process.threadCpuUsage(cpuStart);
    const cpuTimeUs = cpuDelta.user + cpuDelta.system;

    // Enforce Active CPU time budget (Cloudflare Workers active CPU accounting)
    if (status === 'passed' && node.cpuLimitMs > 0 && cpuTimeUs / 1000 > node.cpuLimitMs) {
      status = 'failed';
      const cpuErr = new Error(
        `${ERROR_CODES.CPU_LIMIT}: Test "${fullName}" exceeded active CPU limit ` +
          `(${(cpuTimeUs / 1000).toFixed(2)}ms CPU > ${node.cpuLimitMs}ms limit; wall ${(wallTimeUs / 1000).toFixed(2)}ms)`
      );
      cpuErr.code = ERROR_CODES.CPU_LIMIT;
      error = serializeError(cpuErr);
    }

    // Strict leaked-timer enforcement if opted in
    const totalLeaks = (leakedHandles?.timeouts || 0) + (leakedHandles?.intervals || 0);
    if (status === 'passed' && this.config.strictTimers && totalLeaks > 0) {
      status = 'failed';
      const leakErr = new Error(
        `${ERROR_CODES.LEAKED_HANDLES}: Test "${fullName}" left ${leakedHandles.timeouts} timeout(s) and ` +
          `${leakedHandles.intervals} interval(s) active at teardown.`
      );
      leakErr.code = ERROR_CODES.LEAKED_HANDLES;
      error = serializeError(leakErr);
    }

    return {
      name: node.name,
      fullName,
      status,
      wallTimeUs,
      cpuTimeUs,
      error,
      diagnostics,
      subtests,
      console: this.realm.consoleCapture.drain(),
      leakedHandles: totalLeaks > 0 ? leakedHandles : null,
    };
  }

  async #runWithTimeout(fn, timeoutMs, label, abortController = null) {
    if (!timeoutMs || timeoutMs <= 0) {
      return await fn();
    }
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn()),
        new Promise((_, reject) => {
          timer = globalThis.setTimeout(() => {
            if (abortController) {
              try {
                abortController.abort(new Error(`${ERROR_CODES.WALL_TIMEOUT}: ${label} timed out`));
              } catch {
                // ignore
              }
            }
            const err = new Error(`${ERROR_CODES.WALL_TIMEOUT}: ${label} exceeded wall timeout of ${timeoutMs}ms`);
            err.code = ERROR_CODES.WALL_TIMEOUT;
            reject(err);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) globalThis.clearTimeout(timer);
    }
  }
}

function createSuiteNode(name, parent, opts = {}) {
  return {
    type: 'suite',
    name,
    parent,
    skip: Boolean(opts.skip),
    only: Boolean(opts.only),
    todo: Boolean(opts.todo),
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
    children: [],
  };
}

export function serializeError(err) {
  if (!err) return null;
  if (typeof err !== 'object') {
    return { name: 'Error', message: String(err), stack: '', code: null };
  }
  return {
    name: err.name || 'Error',
    message: err.message || String(err),
    code: err.code || null,
    stack: typeof err.stack === 'string' ? err.stack : '',
    actual: err.actual !== undefined ? safePreview(err.actual) : undefined,
    expected: err.expected !== undefined ? safePreview(err.expected) : undefined,
  };
}

function safePreview(val) {
  try {
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
      return val;
    }
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}
