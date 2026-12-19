import { test } from "node:test";
import assert from "node:assert/strict";

import { ServerHelper } from "./server-helper.js";
import { connectSocket, socketPath, waitFor } from "./test-helpers.mjs";

test("listen() resolves and reports 'started', close() reports 'closed'", async () => {
  const server = new ServerHelper(() => {});
  const path = socketPath();

  assert.equal(server.state, "closed");
  await server.listen(path);
  assert.equal(server.state, "started");

  await server.close();
  assert.equal(server.state, "closed");
});

test("listen() rejects when the path is already bound", async (t) => {
  const path = socketPath();
  const first = new ServerHelper(() => {});
  await first.listen(path);
  t.after(() => first.close());

  const second = new ServerHelper(() => {});
  await assert.rejects(second.listen(path), { code: "EADDRINUSE" });
  assert.equal(second.state, "closed");
});

test("close() destroys open connections and resolves", async (t) => {
  /** @type {Array<import('node:net').Socket>} */
  const accepted = [];
  const server = new ServerHelper((socket) => accepted.push(socket));
  const path = socketPath();
  await server.listen(path);

  const clientSocket = await connectSocket(t, path);
  await waitFor(() => accepted.length === 1, { message: "connection accepted" });

  const clientClosed = new Promise((resolve) =>
    clientSocket.once("close", () => resolve(undefined)),
  );

  // Should not hang: close() destroys the still-open accepted connection.
  await server.close();
  assert.equal(server.state, "closed");
  await clientClosed; // the client end observes the server-side teardown
});

test("close() resolves when a connection errors during teardown", async (t) => {
  /** @type {Array<import('node:net').Socket>} */
  const accepted = [];
  const server = new ServerHelper((socket) => accepted.push(socket));
  const path = socketPath();
  await server.listen(path);

  await connectSocket(t, path);
  await waitFor(() => accepted.length === 1, { message: "connection accepted" });
  const serverSocket = /** @type {import('node:net').Socket} */ (accepted[0]);
  serverSocket.on("error", () => {});

  const closed = server.close();
  serverSocket.destroy(new Error("teardown failure"));

  await closed;
  assert.equal(server.state, "closed");
});

test(
  "close() resolves when a client has stopped reading",
  { timeout: 10_000 },
  async (t) => {
    /** @type {Array<import('node:net').Socket>} */
    const accepted = [];
    const server = new ServerHelper((socket) => accepted.push(socket));
    const path = socketPath();
    await server.listen(path);

    // No "data" listener, so this client never reads.
    await connectSocket(t, path);
    await waitFor(() => accepted.length === 1, { message: "connection accepted" });
    const serverSocket = /** @type {import('node:net').Socket} */ (accepted[0]);
    // More than the socket buffers hold, so the write cannot finish.
    serverSocket.write(Buffer.alloc(4 * 1024 * 1024));

    await server.close();
    assert.equal(server.state, "closed");
  },
);

test("close() is a no-op when already closed", async () => {
  const server = new ServerHelper(() => {});
  const path = socketPath();
  await server.listen(path);

  await server.close();
  await server.close(); // must not throw or hang
  assert.equal(server.state, "closed");
});
