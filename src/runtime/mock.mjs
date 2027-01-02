/**
 * Per-Context Mock & Spy Registry.
 * Compatible with both Jest/Vitest style (`mock.fn`, `mock.spyOn`, `mock.module`)
 * and `node:test` style (`t.mock.fn`, `t.mock.method`, `t.mock.reset`).
 */
export class MockRegistry {
  constructor({ onRegisterModuleMock = null, onClearModuleMocks = null, parentFilePath = null } = {}) {
    this.onRegisterModuleMock = onRegisterModuleMock;
    this.onClearModuleMocks = onClearModuleMocks;
    this.parentFilePath = parentFilePath;

    this.mocks = new Set();
    this.spies = [];
  }

  fn = (implementation = undefined) => {
    let defaultImpl = typeof implementation === 'function' ? implementation : null;
    const onceQueue = [];
    const calls = [];
    const contexts = [];
    const results = [];

    const mockState = {
      calls,
      contexts,
      results,
      callCount: () => calls.length,
      resetCalls: () => {
        calls.length = 0;
        contexts.length = 0;
        results.length = 0;
      },
      mockImplementation(impl) {
        defaultImpl = impl;
        return mockFn;
      },
      mockImplementationOnce(impl) {
        onceQueue.push(impl);
        return mockFn;
      },
    };

    const mockFn = function (...args) {
      const impl = onceQueue.length > 0 ? onceQueue.shift() : defaultImpl;
      const callRecord = args.slice();
      Object.defineProperties(callRecord, {
        args: { value: callRecord, enumerable: false },
        arguments: { value: callRecord, enumerable: false },
        this: { value: this, enumerable: false },
      });
      calls.push(callRecord);
      contexts.push(this);

      if (!impl) {
        results.push({ type: 'return', value: undefined });
        return undefined;
      }

      try {
        const ret = impl.apply(this, args);
        results.push({ type: 'return', value: ret });
        return ret;
      } catch (err) {
        results.push({ type: 'throw', value: err });
        throw err;
      }
    };

    mockFn._isEdgeMock = true;
    mockFn.mock = mockState;
    mockFn.mockImplementation = (impl) => {
      defaultImpl = impl;
      return mockFn;
    };
    mockFn.mockImplementationOnce = (impl) => {
      onceQueue.push(impl);
      return mockFn;
    };
    mockFn.mockReturnValue = (val) => {
      defaultImpl = () => val;
      return mockFn;
    };
    mockFn.mockReturnValueOnce = (val) => {
      onceQueue.push(() => val);
      return mockFn;
    };
    mockFn.mockResolvedValue = (val) => {
      defaultImpl = () => Promise.resolve(val);
      return mockFn;
    };
    mockFn.mockResolvedValueOnce = (val) => {
      onceQueue.push(() => Promise.resolve(val));
      return mockFn;
    };
    mockFn.mockRejectedValue = (err) => {
      defaultImpl = () => Promise.reject(err);
      return mockFn;
    };
    mockFn.mockRejectedValueOnce = (err) => {
      onceQueue.push(() => Promise.reject(err));
      return mockFn;
    };
    mockFn.mockClear = () => {
      calls.length = 0;
      contexts.length = 0;
      results.length = 0;
      return mockFn;
    };
    mockFn.mockReset = () => {
      calls.length = 0;
      contexts.length = 0;
      results.length = 0;
      onceQueue.length = 0;
      defaultImpl = null;
      return mockFn;
    };
    let mockLabel = 'vi.fn()';
    mockFn.mockName = (name) => {
      mockLabel = String(name);
      return mockFn;
    };
    mockFn.getMockName = () => mockLabel;
    mockFn.mockRestore = () => {
      mockFn.mockReset();
    };

    this.mocks.add(mockFn);
    return mockFn;
  };

  spyOn = (target, methodName, accessTypeOrImpl = undefined) => {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
      throw new TypeError('spyOn requires an object or function target');
    }
    const hasOwn = Object.prototype.hasOwnProperty.call(target, methodName);
    const originalDescriptor = hasOwn ? Object.getOwnPropertyDescriptor(target, methodName) : null;

    // Walk prototype chain to discover inherited getter/setter descriptors (e.g. window.navigator, document.visibilityState)
    let protoDesc = originalDescriptor;
    let cur = target;
    while (!protoDesc && cur) {
      cur = Object.getPrototypeOf(cur);
      if (cur) protoDesc = Object.getOwnPropertyDescriptor(cur, methodName);
    }

    const restore = () => {
      try {
        if (hasOwn && originalDescriptor) {
          Object.defineProperty(target, methodName, originalDescriptor);
        } else {
          delete target[methodName];
        }
      } catch {
        // ignore non-configurable restore failures
      }
    };

    if (accessTypeOrImpl === 'get' || accessTypeOrImpl === 'set') {
      if (!hasOwn && !protoDesc) {
        throw new TypeError(`Cannot spy on property "${String(methodName)}" because it does not exist on target`);
      }
      const origAccessor = accessTypeOrImpl === 'get' ? protoDesc?.get : protoDesc?.set;
      const spy = this.fn(typeof origAccessor === 'function' ? origAccessor : undefined);
      spy.mockRestore = restore;
      Object.defineProperty(target, methodName, {
        configurable: true,
        enumerable: protoDesc?.enumerable ?? true,
        get: accessTypeOrImpl === 'get' ? spy : protoDesc?.get,
        set: accessTypeOrImpl === 'set' ? spy : protoDesc?.set,
      });
      this.spies.push({ restore, spy });
      return spy;
    }

    const customImpl = typeof accessTypeOrImpl === 'function' ? accessTypeOrImpl : undefined;
    const original = target[methodName];
    if (!(methodName in target)) {
      throw new TypeError(`Cannot spy on property "${String(methodName)}" because it does not exist on target`);
    }
    if (typeof original !== 'function' && !protoDesc?.get) {
      throw new TypeError(
        `Cannot spy on property "${String(methodName)}" because it is not a function (received ${typeof original})`
      );
    }
    const spy = this.fn(customImpl || (typeof original === 'function' ? original : undefined));
    spy.mockRestore = restore;

    if (protoDesc && protoDesc.get && !protoDesc.set && !protoDesc.writable) {
      Object.defineProperty(target, methodName, {
        configurable: true,
        enumerable: protoDesc.enumerable ?? true,
        writable: true,
        value: spy,
      });
    } else {
      try {
        target[methodName] = spy;
      } catch {
        Object.defineProperty(target, methodName, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: spy,
        });
      }
    }
    this.spies.push({ restore, spy });
    return spy;
  };

  // Alias for node:test `t.mock.method(obj, name, impl)`
  method = (target, methodName, impl) => this.spyOn(target, methodName, impl);

  // Scoped module mock (never leaks outside this isolated v8::Context)
  module = (specifier, factoryOrExports) => {
    if (!this.onRegisterModuleMock) {
      throw new Error('Module mocking is not attached to this context.');
    }
    this.onRegisterModuleMock(specifier, factoryOrExports, this.parentFilePath);
  };

  clearAll = () => {
    for (const m of this.mocks) m.mockClear();
  };

  resetAll = () => {
    for (const m of this.mocks) m.mockReset();
  };

  restoreAll = () => {
    for (let i = this.spies.length - 1; i >= 0; i -= 1) {
      try {
        this.spies[i].restore();
      } catch {
        // ignore
      }
    }
    this.spies.length = 0;
    this.mocks.clear();
    if (this.onClearModuleMocks) this.onClearModuleMocks();
  };

  // node:test alias
  reset = () => this.restoreAll();
}
