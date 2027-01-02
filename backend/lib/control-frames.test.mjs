// Checks the backend against the control-frame fixtures it shares with the
// Kotlin and Swift tests (test-support/protocol/README.md). Frames that only
// `index.js` sends or handles are checked by booting the real entry point.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { masterKeyFrame } from "./master-key-frame.js";
import { parseInit } from "./parse-init.js";
import { envelopeToFrame } from "./sentry-frame.js";
import { delay, waitFor } from "./test-helpers.mjs";

/**
 * @typedef {{ type: string } & Record<string, unknown>} Frame
 * @typedef {object} NodeToNativeCase
 * @property {string} name
 * @property {boolean} [sent] The backend really sends this frame.
 * @property {{ masterKeyHex?: string, envelope?: unknown }} [from]
 * @property {unknown} [frame]
 * @property {string} [raw]
 * @property {string} [note]
 * @property {unknown} [decoded]
 * @property {unknown} [decodedKotlin]
 * @property {unknown} [decodedSwift]
 * @typedef {object} NativeToNodeCase
 * @property {string} name
 * @property {boolean} [sent] Native really sends this frame.
 * @property {unknown} [frame]
 * @property {string} [raw]
 * @property {NodeOutcome} node
 * @typedef {object} NodeOutcome
 * @property {"init" | "fatal" | "stopping" | "ignored" | "messageerror"} outcome
 * @property {string} [rootKeyHex]
 * @property {string} [masterKeyHex]
 * @property {string} [masterKeyWarning]
 * @property {string} [derivesMasterKeyHex]
 * @property {string} [phase]
 * @property {string} [message]
 */

/** @type {{ types: { nativeToNode: string[], nodeToNative: string[] }, nodeToNative: NodeToNativeCase[], nativeToNode: NativeToNodeCase[] }} */
const fixtures = JSON.parse(
  readFileSync(
    new URL("../../test-support/protocol/control-frames.json", import.meta.url),
    "utf8"
  )
);

const LOADER = fileURLToPath(new URL("../loader.mjs", import.meta.url));
const EXIT_TIMEOUT_MS = 5000;

/** How the backend builds each frame it sends from `lib/`. */
const BUILT_IN_LIB = {
  /** @param {NonNullable<NodeToNativeCase["from"]>} from */
  "master-key": (from) =>
    masterKeyFrame(Buffer.from(from.masterKeyHex ?? "", "hex")),
  /** @param {NonNullable<NodeToNativeCase["from"]>} from */
  "sentry-event": (from) => envelopeToFrame(structuredClone(from.envelope)),
  /** @param {NonNullable<NodeToNativeCase["from"]>} from */
  "sentry-envelope": (from) => envelopeToFrame(structuredClone(from.envelope)),
};
/** Frames `index.js` sends itself; the boot tests below compare them. */
const SENT_BY_INDEX = ["started", "ready", "stopping", "error"];

const CASE_KEYS = ["name", "frame", "raw", "sent", "from", "note"];
const NODE_TO_NATIVE_KEYS = [
  ...CASE_KEYS,
  "decoded",
  "decodedKotlin",
  "decodedSwift",
  "acceptedKeyHex",
];
const NATIVE_TO_NODE_KEYS = [...CASE_KEYS, "node"];
const OUTCOME_KEYS = [
  "outcome",
  "rootKeyHex",
  "masterKeyHex",
  "masterKeyWarning",
  "derivesMasterKeyHex",
  "phase",
  "message",
];

/**
 * @param {object} value
 * @param {string[]} allowed
 * @param {string} where
 */
function assertKnownKeys(value, allowed, where) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  assert.deepEqual(unknown, [], `${where}: unknown keys`);
}

/** @param {NodeToNativeCase | NativeToNodeCase} fixtureCase */
const wireText = (fixtureCase) =>
  fixtureCase.raw ?? JSON.stringify(fixtureCase.frame);

/** @param {NodeToNativeCase | NativeToNodeCase} fixtureCase */
const typeOf = (fixtureCase) =>
  /** @type {Partial<Frame> | null | undefined} */ (fixtureCase.frame)?.type;

/**
 * The one frame of `type` the fixtures mark as really sent by the backend.
 *
 * @param {string} type
 * @returns {Frame}
 */
function sentFrame(type) {
  const matches = fixtures.nodeToNative.filter(
    (c) => c.sent && typeOf(c) === type
  );
  assert.equal(matches.length, 1, `one sent "${type}" fixture`);
  return /** @type {Frame} */ (matches[0].frame);
}

/** @param {NodeOutcome["outcome"]} outcome */
const casesWithOutcome = (outcome) =>
  fixtures.nativeToNode.filter((c) => c.node.outcome === outcome);

/**
 * Boots the real backend in a child process and plays native's end of the
 * control socket, framing by hand so the code under test decodes nothing.
 *
 * @param {import('node:test').TestContext} t
 */
async function bootBackend(t) {
  const dir = await mkdtemp(join(tmpdir(), "comapeo-frames-"));
  const controlSocketPath = join(dir, "control.sock");
  const child = spawn(
    process.execPath,
    [
      LOADER,
      join(dir, "rpc.sock"),
      controlSocketPath,
      join(dir, "storage"),
      "",
      "",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  /** @type {Promise<number | null>} */
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    await rm(dir, { recursive: true, force: true });
  });

  const socket = await connectWhenBound(controlSocketPath);
  t.after(() => socket.destroy());
  /** @type {Frame[]} */
  const received = [];
  let buffered = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const end = 4 + buffered.readUInt32LE(0);
      if (buffered.length < end) break;
      received.push(JSON.parse(buffered.toString("utf8", 4, end)));
      buffered = buffered.subarray(end);
    }
  });

  return {
    received,
    output: () => output,
    /** @param {string} text */
    send(text) {
      const body = Buffer.from(text);
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length);
      socket.write(Buffer.concat([head, body]));
    },
    /** @param {string} type */
    async frame(type) {
      await waitFor(() => received.some((frame) => frame.type === type), {
        timeout: EXIT_TIMEOUT_MS,
        message: `"${type}" frame\n${output}`,
      });
    },
    /** @returns {Promise<number | null>} */
    exit: () =>
      Promise.race([
        exited,
        // Unreferenced, so the timer does not hold the test process open
        // once the backend has exited.
        sleep(EXIT_TIMEOUT_MS, undefined, { ref: false }).then(() => {
          throw new Error(`backend still running\n${output}`);
        }),
      ]),
  };
}

/**
 * @param {string} path
 * @returns {Promise<net.Socket>}
 */
async function connectWhenBound(path) {
  const deadline = Date.now() + EXIT_TIMEOUT_MS;
  for (;;) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = net.connect(path);
        socket.once("connect", () => resolve(socket));
        socket.once("error", reject);
      });
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(20);
    }
  }
}

test("fixture cases are shaped as the README documents", () => {
  assertKnownKeys(fixtures, ["types", "nodeToNative", "nativeToNode"], "file");
  assert.ok(fixtures.nodeToNative.length > 0, "nodeToNative cases");
  assert.ok(fixtures.nativeToNode.length > 0, "nativeToNode cases");

  for (const fixtureCase of [
    ...fixtures.nodeToNative,
    ...fixtures.nativeToNode,
  ]) {
    assert.equal(
      "frame" in fixtureCase,
      !("raw" in fixtureCase),
      `${fixtureCase.name}: one of "frame" or "raw"`
    );
  }
  for (const fixtureCase of fixtures.nodeToNative) {
    const { name } = fixtureCase;
    assertKnownKeys(fixtureCase, NODE_TO_NATIVE_KEYS, name);
    const perLanguage =
      "decodedKotlin" in fixtureCase || "decodedSwift" in fixtureCase;
    if (!perLanguage) {
      assert.ok("decoded" in fixtureCase, `${name}: needs "decoded"`);
      continue;
    }
    assert.ok(
      "decodedKotlin" in fixtureCase &&
        "decodedSwift" in fixtureCase &&
        !("decoded" in fixtureCase),
      `${name}: needs decodedKotlin and decodedSwift, and no "decoded"`
    );
    assert.ok(fixtureCase.note, `${name}: a disagreement needs a note`);
  }
  for (const fixtureCase of fixtures.nativeToNode) {
    const { name, node } = fixtureCase;
    assertKnownKeys(fixtureCase, NATIVE_TO_NODE_KEYS, name);
    assertKnownKeys(node, OUTCOME_KEYS, `${name}: node`);
    if (node.outcome === "fatal") {
      assert.ok(node.phase, `${name}: a fatal outcome names its phase`);
      assert.ok(node.message, `${name}: a fatal outcome names its message`);
    }
  }
});

test("fixtures name a sent example for every frame type", () => {
  for (const [direction, cases] of /** @type {const} */ ([
    ["nodeToNative", fixtures.nodeToNative],
    ["nativeToNode", fixtures.nativeToNode],
  ])) {
    const sent = new Set(cases.filter((c) => c.sent).map(typeOf));
    assert.deepEqual(
      [...sent].toSorted(),
      fixtures.types[direction].toSorted(),
      `${direction} cases marked "sent"`
    );
  }
});

test("every backend frame type is listed for the lib/ comparison or the boot tests", () => {
  assert.deepEqual(
    [...Object.keys(BUILT_IN_LIB), ...SENT_BY_INDEX].toSorted(),
    fixtures.types.nodeToNative.toSorted()
  );
});

test("frames built in lib/ equal their fixtures", async (t) => {
  for (const [type, build] of Object.entries(BUILT_IN_LIB)) {
    const fixtureCase = fixtures.nodeToNative.find(
      (c) => c.sent && typeOf(c) === type
    );
    assert.ok(fixtureCase?.from, `sent "${type}" fixture with a "from"`);
    await t.test(fixtureCase.name, () => {
      assert.deepEqual(build(fixtureCase.from ?? {}), fixtureCase.frame);
    });
  }
});

test("parseInit accepts back the master-key frame the backend builds", () => {
  const masterKeyCase = fixtures.nodeToNative.find(
    (c) => c.sent && typeOf(c) === "master-key"
  );
  const masterKeyHex = masterKeyCase?.from?.masterKeyHex;
  assert.ok(masterKeyHex, "a sent master-key fixture with its key");
  const [sentInit] = casesWithOutcome("init").filter((c) => c.sent);

  const { masterKey } = masterKeyFrame(Buffer.from(masterKeyHex, "hex"));
  const result = parseInit({
    .../** @type {Frame} */ (sentInit.frame),
    masterKey,
  });

  if (result.ok === false) assert.fail(result.error.message);
  assert.equal(result.masterKeyWarning, undefined);
  assert.equal(result.masterKey?.toString("hex"), masterKeyHex);
});

// The fatal init fixtures are checked against the booted backend below.
test("parseInit reads every accepted init fixture as the fixture says", async (t) => {
  const initCases = casesWithOutcome("init");
  assert.ok(initCases.length > 0);
  for (const { name, frame, node } of initCases) {
    await t.test(name, () => {
      const result = parseInit(/** @type {Record<string, unknown>} */ (frame));
      // `=== false`, not `!ok`: truthiness doesn't narrow a JSDoc union.
      if (result.ok === false) assert.fail(result.error.message);
      assert.equal(result.rootKey.toString("hex"), node.rootKeyHex);
      assert.equal(result.masterKey?.toString("hex"), node.masterKeyHex);
      assert.equal(result.masterKeyWarning?.reason, node.masterKeyWarning);
    });
  }
});

test(
  "booted backend: a sent init fixture is answered with the fixture frames",
  { concurrency: true },
  async (t) => {
    const sentInits = casesWithOutcome("init").filter((c) => c.sent);
    assert.ok(sentInits.length > 0);
    await Promise.all(
      sentInits.map((fixtureCase) =>
        t.test(fixtureCase.name, async (t) => {
          const backend = await bootBackend(t);
          await backend.frame("started");
          backend.send(wireText(fixtureCase));
          await backend.frame("ready");
          const { derivesMasterKeyHex } = fixtureCase.node;
          if (derivesMasterKeyHex) {
            assert.equal(
              sentFrame("master-key").masterKey,
              Buffer.from(derivesMasterKeyHex, "hex").toString("base64"),
              "the master-key fixture is the key this root key derives"
            );
          }
          assert.deepEqual(backend.received, [
            sentFrame("started"),
            ...(derivesMasterKeyHex ? [sentFrame("master-key")] : []),
            sentFrame("ready"),
          ]);
        })
      )
    );
  }
);

test(
  "booted backend: every fatal fixture is answered with an error frame",
  { concurrency: true },
  async (t) => {
    const errorFixture = sentFrame("error");
    const fatalCases = casesWithOutcome("fatal");
    assert.ok(fatalCases.length > 0);
    await Promise.all(
      fatalCases.map((fixtureCase) =>
        t.test(fixtureCase.name, async (t) => {
          const backend = await bootBackend(t);
          await backend.frame("started");
          backend.send(wireText(fixtureCase));
          await backend.frame("error");

          assert.equal(backend.received.length, 2, backend.output());
          const error = backend.received[1];
          assert.equal(error.phase, fixtureCase.node.phase);
          assert.ok(
            String(error.message).includes(String(fixtureCase.node.message)),
            `message was ${error.message}`
          );
          assert.deepEqual(
            Object.keys(error).toSorted(),
            Object.keys(errorFixture).toSorted()
          );
          for (const [field, value] of Object.entries(error)) {
            assert.equal(typeof value, typeof errorFixture[field], field);
          }
          assert.equal(await backend.exit(), 1);
        })
      )
    );
  }
);

test("booted backend: ignored and unparseable fixtures change nothing, then shutdown is answered with stopping", async (t) => {
  const harmless = [
    ...casesWithOutcome("ignored"),
    ...casesWithOutcome("messageerror"),
  ];
  const shutdowns = casesWithOutcome("stopping");
  assert.ok(harmless.length > 0);
  assert.equal(shutdowns.length, 1);

  const backend = await bootBackend(t);
  await backend.frame("started");
  for (const fixtureCase of harmless) backend.send(wireText(fixtureCase));
  backend.send(wireText(shutdowns[0]));
  await backend.frame("stopping");

  assert.deepEqual(backend.received, [
    sentFrame("started"),
    sentFrame("stopping"),
  ]);
  assert.equal(await backend.exit(), 0);
});

test("fixtures cover every outcome this file knows how to check", () => {
  const checked = ["init", "fatal", "stopping", "ignored", "messageerror"];
  for (const { name, node } of fixtures.nativeToNode) {
    assert.ok(checked.includes(node.outcome), `${name}: ${node.outcome}`);
  }
});
