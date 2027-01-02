// Boots the real backend entry in a child process and plays the native side
// over the control socket. The one place that tests boot, fatal and shutdown.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closeComapeoCoreClient,
  createComapeoCoreClient,
} from "@comapeo/ipc/client.js";

import { SocketMessagePort } from "./lib/message-port.js";
import { delay, waitFor } from "./lib/test-helpers.mjs";

const LOADER = fileURLToPath(new URL("./loader.mjs", import.meta.url));
// Well inside the shortest native stop timeout (5 s on iOS).
const EXIT_TIMEOUT_MS = 3000;

/**
 * @typedef {{ type: string } & Record<string, unknown>} Frame
 */

/**
 * Spawns the backend and connects a control client to it, without sending
 * `init`.
 *
 * @param {import('node:test').TestContext} t
 * @param {string[]} [flags] Extra argv, e.g. the `--sentry*` flags.
 * @param {{ storageDir?: string, execArgv?: string[] }} [options]
 */
async function spawnBackend(t, flags = [], { storageDir, execArgv = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "comapeo-boot-"));
  const rpcSocketPath = join(dir, "rpc.sock");
  const controlSocketPath = join(dir, "control.sock");
  const child = spawn(
    process.execPath,
    [
      ...execArgv,
      LOADER,
      rpcSocketPath,
      controlSocketPath,
      storageDir ?? join(dir, "storage"),
      "",
      "",
      ...flags,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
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

  const control = await connectControl(t, controlSocketPath);

  return {
    control,
    rpcSocketPath,
    output: () => output,
    /** @param {NodeJS.Signals} name */
    signal: (name) => child.kill(name),
    /**
     * Resolves with the exit code. Rejects if the backend is still running
     * after `EXIT_TIMEOUT_MS`.
     *
     * @returns {Promise<number | null>}
     */
    exit() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `backend still running after ${EXIT_TIMEOUT_MS} ms\n${output}`,
            ),
          );
        }, EXIT_TIMEOUT_MS);
        exited.then((code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    },
  };
}

/**
 * Spawns the backend and takes it to `ready` the way native does.
 *
 * @param {import('node:test').TestContext} t
 * @param {string[]} [flags]
 * @param {Parameters<typeof spawnBackend>[2]} [options]
 */
async function bootBackend(t, flags, options) {
  const backend = await spawnBackend(t, flags, options);
  await backend.control.frame("started");
  backend.control.send({
    type: "init",
    rootKey: randomBytes(16).toString("base64"),
  });
  await backend.control.frame("ready");
  return backend;
}

/**
 * A control-socket client speaking the wire format directly (4-byte
 * little-endian length + JSON), so the test does not lean on the code under
 * test to decode frames.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} path
 */
async function connectControl(t, path) {
  const socket = await connectWhenBound(t, path);
  /** @type {Frame[]} */
  const frames = [];
  let buffered = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const end = 4 + buffered.readUInt32LE(0);
      if (buffered.length < end) break;
      frames.push(JSON.parse(buffered.toString("utf8", 4, end)));
      buffered = buffered.subarray(end);
    }
  });
  let closed = false;
  socket.once("close", () => (closed = true));

  return {
    frames,
    types: () => frames.map((frame) => frame.type),
    /**
     * Several frames go out in one write, so the backend reads them together.
     *
     * @param {Frame[]} toSend
     */
    send(...toSend) {
      socket.write(
        Buffer.concat(
          toSend.flatMap((frame) => {
            const body = Buffer.from(JSON.stringify(frame));
            const head = Buffer.alloc(4);
            head.writeUInt32LE(body.length);
            return [head, body];
          }),
        ),
      );
    },
    /**
     * Resolves with the first frame of `type` once it has arrived.
     *
     * @param {string} type
     */
    async frame(type) {
      await waitFor(() => frames.some((frame) => frame.type === type), {
        timeout: 10_000,
        message: `"${type}" frame (got ${frames.map((f) => f.type)})`,
      });
      return /** @type {Frame} */ (frames.find((f) => f.type === type));
    },
    async closed() {
      await waitFor(() => closed, { message: "control socket closed" });
    },
  };
}

/**
 * The backend binds its sockets some time after spawn, so retry until the
 * connect succeeds.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} path
 * @returns {Promise<net.Socket>}
 */
async function connectWhenBound(t, path) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const socket = net.connect(path);
    const error = await new Promise((resolve) => {
      socket.once("connect", () => resolve(undefined));
      socket.once("error", resolve);
    });
    if (!error) {
      socket.on("error", () => {});
      t.after(() => socket.destroy());
      return socket;
    }
    if (Date.now() > deadline) throw error;
    await delay(20);
  }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string} path
 */
async function connectRpc(t, path) {
  const socket = await connectWhenBound(t, path);
  const port = new SocketMessagePort(socket);
  const client = createComapeoCoreClient(port);
  port.start();
  t.after(() => closeComapeoCoreClient(client));
  return client;
}

test("shutdown: exits with local peer discovery running", async (t) => {
  const backend = await bootBackend(t);
  const client = await connectRpc(t, backend.rpcSocketPath);
  await client.startLocalPeerDiscoveryServer();

  backend.control.send({ type: "shutdown" });

  assert.equal(await backend.exit(), 0, backend.output());
});

test("shutdown: a step that fails does not skip the rest", async (t) => {
  const backend = await bootBackend(t);
  const client = await connectRpc(t, backend.rpcSocketPath);
  const { port } = await client.startLocalPeerDiscoveryServer();
  // A connection core cannot force-close, so its discovery stop rejects.
  const raw = net.connect(port, "127.0.0.1");
  raw.on("error", () => {});
  t.after(() => raw.destroy());
  await new Promise((resolve) => raw.once("connect", resolve));

  backend.control.send({ type: "shutdown" });

  await backend.control.closed();
  assert.ok(!backend.control.types().includes("error"), backend.output());
  raw.destroy();
  assert.equal(await backend.exit(), 0, backend.output());
});

test("shutdown: sent straight after init stops the boot", async (t) => {
  const backend = await spawnBackend(t);
  await backend.control.frame("started");

  backend.control.send(
    { type: "init", rootKey: randomBytes(16).toString("base64") },
    { type: "shutdown" },
  );

  assert.equal(await backend.exit(), 0, backend.output());
  await backend.control.closed();
  const types = backend.control.types();
  assert.ok(types.includes("stopping"), String(types));
  assert.ok(!types.includes("ready"), String(types));
});

test("shutdown: a second shutdown frame is ignored", async (t) => {
  const backend = await bootBackend(t);

  backend.control.send({ type: "shutdown" }, { type: "shutdown" });

  assert.equal(await backend.exit(), 0, backend.output());
  assert.deepEqual(backend.control.types(), [
    "started",
    "master-key",
    "ready",
    "stopping",
  ]);
});

test("shutdown: Sentry is flushed before the control socket closes", async (t) => {
  const backend = await bootBackend(t, [
    "--sentryDsn=https://public@sentry.invalid/1",
  ]);

  backend.control.send({ type: "shutdown" });

  assert.equal(await backend.exit(), 0, backend.output());
  const afterStopping = backend.control.frames.slice(
    backend.control.types().indexOf("stopping") + 1,
  );
  const envelopes = afterStopping
    .filter((frame) => frame.type === "sentry-envelope")
    .map((frame) => Buffer.from(String(frame.data), "base64").toString());
  assert.ok(
    envelopes.some((e) => e.includes("comapeo.shutdown.phase_duration_ms")),
    "shutdown phase metric reached the control client",
  );
});

test("control frame typed as an inherited Object property is ignored", async (t) => {
  const backend = await bootBackend(t);

  backend.control.send({ type: "valueOf" });
  backend.control.send({ type: "shutdown" });

  assert.equal(await backend.exit(), 0, backend.output());
  assert.ok(!backend.control.types().includes("error"));
});

test("fatal: the first of two failures is the one reported", async (t) => {
  const backend = await bootBackend(t);

  backend.control.send({ type: "error-native", phase: "a", message: "first" });
  backend.control.send({ type: "error-native", phase: "b", message: "second" });

  assert.equal(await backend.exit(), 1, backend.output());
  const errors = backend.control.frames.filter((f) => f.type === "error");
  assert.deepEqual(
    errors.map(({ phase, message }) => ({ phase, message })),
    [{ phase: "a", message: "first" }],
  );
});

test("fatal: a shutdown that follows does not replace the error", async (t) => {
  const backend = await bootBackend(t);

  backend.control.send(
    { type: "error-native", phase: "a", message: "first" },
    { type: "shutdown" },
  );

  assert.equal(await backend.exit(), 1, backend.output());
  await backend.control.closed();
  assert.equal(backend.control.types().at(-1), "error");
});

test("init: a malformed rootKey is reported as an init-phase error", async (t) => {
  const backend = await spawnBackend(t);
  await backend.control.frame("started");

  backend.control.send({ type: "init", rootKey: 12345 });

  const error = await backend.control.frame("error");
  assert.equal(error.phase, "init");
  assert.match(String(error.message), /rootKey/);
  assert.equal(await backend.exit(), 1, backend.output());
});

test("construct: a storage path that is a file is reported as a construct-phase error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "comapeo-construct-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storageDir = join(dir, "not-a-dir");
  await writeFile(storageDir, "");
  const backend = await spawnBackend(t, [], { storageDir });
  await backend.control.frame("started");

  backend.control.send({
    type: "init",
    rootKey: randomBytes(16).toString("base64"),
  });

  const error = await backend.control.frame("error");
  assert.equal(error.phase, "construct", String(error.message));
  // The key is sent before the build, so a failed build does not lose it.
  assert.deepEqual(backend.control.types(), ["started", "master-key", "error"]);
  assert.equal(await backend.exit(), 1, backend.output());
});

test("runtime: an uncaught exception is reported as a runtime-phase error", async (t) => {
  const throwOnSignal = `process.on("SIGUSR2", () => { throw new Error("thrown at runtime"); });`;
  const backend = await bootBackend(t, [], {
    execArgv: [
      `--import=data:text/javascript,${encodeURIComponent(throwOnSignal)}`,
    ],
  });

  backend.signal("SIGUSR2");

  const error = await backend.control.frame("error");
  assert.equal(error.phase, "runtime");
  assert.equal(error.message, "thrown at runtime");
  assert.equal(await backend.exit(), 1, backend.output());
});
