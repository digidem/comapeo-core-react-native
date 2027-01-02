/**
 * `initSentry` against the real `@sentry/core` client pipeline (scope
 * processors, beforeSend, beforeSendTransaction, transport), which
 * `@sentry/react-native` runs unchanged. Only `Sentry.init` is stood in
 * for: it binds a core client with a recording transport, as RN's
 * `initAndBind` does with its own client.
 */

const { SENTRY_OWNED_GLOBAL_KEY } = require("../sentry-tags");

describe("initSentry with the real @sentry/core pipeline", () => {
  let core;
  let envelopes;

  beforeEach(() => {
    jest.resetModules();
    delete globalThis.__SENTRY__;
    delete globalThis[SENTRY_OWNED_GLOBAL_KEY];
    envelopes = [];
    core = jest.requireActual("@sentry/core");

    class TestClient extends core.Client {
      eventFromException(error) {
        return core.resolvedSyncPromise({
          exception: { values: [{ type: error.name, value: error.message }] },
        });
      }
      eventFromMessage(message) {
        return core.resolvedSyncPromise({ message });
      }
    }

    jest.doMock("../ComapeoCoreModule", () => ({
      state: { addListener: jest.fn() },
      rpcTimeoutDetails: new WeakMap(),
      readSentryConfig: () => ({ dsn: "https://x@sentry.io/1" }),
      readSentryPreferencesAtLaunch: () => ({
        diagnosticsEnabled: true,
        applicationUsageData: false,
        debug: true,
      }),
      readCurrentSentryPreferences: jest.fn(),
      readRootUserIdNative: jest.fn(),
      setDiagnosticsEnabledNative: jest.fn(),
      setApplicationUsageDataNative: jest.fn(),
      setDebugEnabledNative: jest.fn(),
    }));
    jest.doMock("react-native", () => ({
      Platform: { OS: "android" },
      AppState: { addEventListener: jest.fn() },
    }));
    jest.doMock("@sentry/react-native", () => ({
      init: (options) => {
        const client = new TestClient({
          ...options,
          integrations: [],
          stackParser: () => [],
          transport: () => ({
            send: (envelope) => {
              envelopes.push(envelope);
              return Promise.resolve({});
            },
            flush: () => Promise.resolve(true),
          }),
        });
        core.setCurrentClient(client);
        client.init();
      },
      getClient: core.getClient,
      getGlobalScope: core.getGlobalScope,
      setUser: core.setUser,
    }));
  });

  afterEach(() => {
    delete globalThis.__SENTRY__;
  });

  function sentItems(type) {
    return envelopes
      .flatMap((envelope) => envelope[1])
      .filter(([header]) => header.type === type)
      .map(([, payload]) => JSON.stringify(payload));
  }

  test("transactions are scrubbed before they are sent", async () => {
    const { initSentry } = require("../sentry");
    initSentry();

    core.startSpan(
      {
        name: "rpc",
        op: "rpc.client",
        forceTransaction: true,
        attributes: { note: "rootKey=ROOTKEYSECRET" },
      },
      () => {
        core.startSpan(
          {
            name: "child masterKey=CHILDSECRET",
            attributes: { query: "lat=12.3456" },
          },
          () => {},
        );
      },
    );
    await core.flush();

    const [transaction] = sentItems("transaction");
    expect(transaction).toContain("[redacted]");
    expect(transaction).not.toContain("ROOTKEYSECRET");
    expect(transaction).not.toContain("CHILDSECRET");
    expect(transaction).not.toContain("12.3456");
  });

  test("the host beforeSend sees an error event only after scrubbing", async () => {
    const seen = [];
    const { initSentry } = require("../sentry");
    initSentry({
      beforeSend: (event) => {
        seen.push(JSON.stringify(event));
        return event;
      },
    });

    core.captureException(new Error("rootKey=ERRORSECRET"));
    await core.flush();

    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain("ERRORSECRET");
    expect(sentItems("event")[0]).not.toContain("ERRORSECRET");
  });
});
