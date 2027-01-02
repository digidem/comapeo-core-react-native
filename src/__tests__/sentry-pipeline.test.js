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

  test("transactions are scrubbed after every event processor, a host's included", async () => {
    const { initSentry } = require("../sentry");
    initSentry();
    core.addEventProcessor((event) => {
      event.extra = { note: "masterKey=LATESECRET" };
      return event;
    });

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
    expect(transaction).not.toContain("LATESECRET");
  });

  test("user feedback is scrubbed before it is sent", async () => {
    const { initSentry } = require("../sentry");
    initSentry();

    core.captureFeedback({ message: "crashed at lat=12.3456" });
    await core.flush();

    const [feedback] = sentItems("feedback");
    expect(feedback).toContain("[redacted]");
    expect(feedback).not.toContain("12.3456");
  });
});
