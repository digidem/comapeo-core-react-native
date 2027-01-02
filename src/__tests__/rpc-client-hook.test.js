/**
 * RN-side onRequestHook split, mirroring backend's
 * `sentry.test.mjs` debug-on/debug-off cases. The metric is recorded on
 * EVERY call; the per-RPC span only runs under `diagnosticsEnabled &&
 * debug` with Sentry initialised.
 *
 * `debugTracingEnabled` and the `createComapeoCoreClient` call are both
 * evaluated at module construction, so each case uses `jest.resetModules`
 * + per-case `jest.doMock` to capture a fresh hook.
 */

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup({ debug, diagnosticsEnabled = true, sentryInitialized = true }) {
  let capturedHook;
  let capturedTimeout;
  let backendState = "STARTED";
  const nativeListeners = {};
  const startSpan = jest.fn((_opts, cb) =>
    cb({ setAttribute: jest.fn(), setStatus: jest.fn() }),
  );
  const rpcClientMetric = jest.fn();
  const captureException = jest.fn();

  jest.resetModules();

  jest.doMock("expo", () => {
    class NativeModule {}
    class EventEmitter {
      addListener() {}
      removeListener() {}
      emit() {}
    }
    return {
      NativeModule,
      EventEmitter,
      requireNativeModule: () => ({
        sentryConfig: {},
        sentryPreferencesAtLaunch: {
          diagnosticsEnabled,
          applicationUsageData: false,
          debug,
        },
        postMessage: jest.fn(),
        getState: () => backendState,
        addListener: jest.fn((name, listener) => {
          nativeListeners[name] = listener;
        }),
        removeListener: jest.fn(),
      }),
    };
  });

  jest.doMock("@comapeo/ipc/client.js", () => ({
    createComapeoCoreClient: (_port, opts) => {
      capturedHook = opts.onRequestHook;
      capturedTimeout = opts.timeout;
      return {};
    },
    createComapeoServicesClient: () => ({}),
  }));

  jest.doMock("@sentry/react-native", () => ({
    getClient: () => (sentryInitialized ? {} : undefined),
    getActiveSpan: () => null,
    startSpan,
    captureException,
  }));

  jest.doMock("@sentry/core", () => ({
    getTraceData: () => ({}),
    startNewTrace: (cb) => cb(),
  }));

  jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));

  jest.doMock("../sentry-metrics", () => ({
    rpcClientMetric,
    rpcStatusFor: jest.requireActual("../sentry-metrics").rpcStatusFor,
  }));

  const { rpcTimeoutDetails } = require("../ComapeoCoreModule");
  return {
    rpcTimeoutDetails,
    capturedHook: () => capturedHook,
    capturedTimeout: () => capturedTimeout,
    setBackendState: (next) => {
      backendState = next;
      nativeListeners.stateChange?.({ state: next });
    },
    startSpan,
    rpcClientMetric,
    captureException,
  };
}

// Shaped like rpc-reflector's TimeoutError.
function timeoutError() {
  return Object.assign(new Error("timed out"), {
    name: "RpcTimeout",
    code: "RPC_TIMEOUT",
  });
}

describe("core RPC timeout", () => {
  test("30s for every method except the project invite", () => {
    const timeout = setup({ debug: false }).capturedTimeout();
    expect(timeout(["$member", "invite"])).toBe(Infinity);
    expect(timeout(["$member", "getMany"])).toBe(30_000);
    expect(timeout(["invite", "accept"])).toBe(30_000);
    expect(timeout(["listProjects"])).toBe(30_000);
  });
});

describe("onRequestHook", () => {
  test("debug=false: records the metric, never starts a span", async () => {
    const { capturedHook, startSpan, rpcClientMetric } = setup({ debug: false });
    const next = jest.fn(() => Promise.resolve("response"));
    capturedHook()({ method: ["someMethod"] }, next);
    await flushMicrotasks();

    expect(next).toHaveBeenCalledTimes(1);
    expect(startSpan).not.toHaveBeenCalled();
    expect(rpcClientMetric).toHaveBeenCalledTimes(1);
    expect(rpcClientMetric.mock.calls[0][0]).toBe("someMethod");
    expect(rpcClientMetric.mock.calls[0][1]).toBe("ok");
  });

  test("debug=true + Sentry up: starts a span AND records the metric", async () => {
    const { capturedHook, startSpan, rpcClientMetric } = setup({ debug: true });
    const next = jest.fn(() => Promise.resolve("response"));
    capturedHook()({ method: ["someMethod"] }, next);
    await flushMicrotasks();

    expect(startSpan).toHaveBeenCalledTimes(1);
    expect(rpcClientMetric).toHaveBeenCalledTimes(1);
    expect(rpcClientMetric.mock.calls[0][0]).toBe("someMethod");
  });

  test("a timeout records the backend state and that it did not change", async () => {
    const { capturedHook, rpcClientMetric, rpcTimeoutDetails } = setup({ debug: false });
    const error = timeoutError();
    capturedHook()({ method: ["someMethod"] }, () => Promise.reject(error));
    await flushMicrotasks();

    expect(rpcClientMetric.mock.calls[0][1]).toBe("timeout");
    expect(rpcClientMetric.mock.calls[0][3]).toEqual({
      backend_state: "STARTED",
      backend_state_changed: false,
    });
    // Kept against the error so a host capture of it can be tagged.
    expect(rpcTimeoutDetails.get(error)).toEqual({
      method: "someMethod",
      backendState: "STARTED",
      backendStateChanged: false,
    });
  });

  test("a timeout records a state change that happened while the call was pending", async () => {
    const { capturedHook, rpcClientMetric, rpcTimeoutDetails, setBackendState } = setup({
      debug: true,
    });
    const error = timeoutError();
    let reject;
    capturedHook()(
      { method: ["someMethod"] },
      () => new Promise((_, rej) => (reject = rej)),
    );
    setBackendState("ERROR");
    setBackendState("STARTED");
    reject(error);
    await flushMicrotasks();

    expect(rpcClientMetric.mock.calls[0][3]).toEqual({
      backend_state: "STARTED",
      backend_state_changed: true,
    });
    expect(rpcTimeoutDetails.get(error)?.backendStateChanged).toBe(true);
  });

  test("a timeout error from the backend is not treated as an RPC timeout", async () => {
    const { capturedHook, rpcClientMetric, rpcTimeoutDetails } = setup({ debug: false });
    const error = Object.assign(new Error("sync timed out"), {
      name: "SyncTimeoutError",
      code: "SYNC_TIMEOUT_ERROR",
    });
    capturedHook()({ method: ["someMethod"] }, () => Promise.reject(error));
    await flushMicrotasks();

    expect(rpcClientMetric.mock.calls[0][1]).toBe("error");
    expect(rpcClientMetric.mock.calls[0][3]).toBeUndefined();
    expect(rpcTimeoutDetails.has(error)).toBe(false);
  });

  test("debug=false: a rejecting RPC records the error metric but is never captured", async () => {
    const { capturedHook, captureException, rpcClientMetric } = setup({ debug: false });
    const next = jest.fn(() => Promise.reject(new Error("boom")));
    capturedHook()({ method: ["someMethod"] }, next);
    await flushMicrotasks();

    expect(rpcClientMetric).toHaveBeenCalledTimes(1);
    expect(rpcClientMetric.mock.calls[0][1]).toBe("error");
    // Capture is the caller's decision, not the hook's.
    expect(captureException).not.toHaveBeenCalled();
  });

  test("debug=true: a rejecting RPC marks the span errored but is never captured", async () => {
    const { capturedHook, captureException, startSpan } = setup({ debug: true });
    const next = jest.fn(() => Promise.reject(new Error("boom")));
    capturedHook()({ method: ["someMethod"] }, next);
    await flushMicrotasks();

    expect(startSpan).toHaveBeenCalledTimes(1);
    expect(captureException).not.toHaveBeenCalled();
  });

  test("debug=true + Sentry not initialised: records the metric, never starts a span", async () => {
    const { capturedHook, startSpan, rpcClientMetric } = setup({
      debug: true,
      sentryInitialized: false,
    });
    const next = jest.fn(() => Promise.resolve("response"));
    capturedHook()({ method: ["someMethod"] }, next);
    await flushMicrotasks();

    expect(next).toHaveBeenCalledTimes(1);
    expect(startSpan).not.toHaveBeenCalled();
    expect(rpcClientMetric).toHaveBeenCalledTimes(1);
  });
});
