// Checks SocketMessagePort against the byte-level fixtures it shares with
// the Swift tests (test-support/protocol/README.md).

import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";

import { SocketMessagePort } from "./message-port.js";
import { connectedSocketPair, waitFor } from "./test-helpers.mjs";

/** @type {{ streams: Array<{ name: string, payloads: string[], hex: string }> }} */
const fixtures = JSON.parse(
  readFileSync(
    new URL("../../test-support/protocol/wire-framing.json", import.meta.url),
    "utf8"
  )
);

for (const { name, payloads, hex } of fixtures.streams) {
  test(`postMessage writes the fixture bytes: ${name}`, async (t) => {
    const { serverSocket, clientSocket } = await connectedSocketPair(t);
    let written = Buffer.alloc(0);
    clientSocket.on("data", (chunk) => {
      written = Buffer.concat([written, chunk]);
    });
    const port = new SocketMessagePort(serverSocket);

    for (const payload of payloads) port.postMessage(JSON.parse(payload));

    await waitFor(() => written.length >= hex.length / 2, {
      message: "bytes written",
    });
    assert.equal(written.toString("hex"), hex);
  });

  for (const [delivery, chunkSize] of /** @type {const} */ ([
    ["in one write", Infinity],
    ["three bytes at a time", 3],
  ])) {
    test(`the fixture bytes arrive as the fixture payloads, ${delivery}: ${name}`, async (t) => {
      const { serverSocket, clientSocket } = await connectedSocketPair(t);
      const port = new SocketMessagePort(serverSocket);
      /** @type {unknown[]} */
      const received = [];
      port.addEventListener("message", (event) => received.push(event.data));
      port.start();

      const bytes = Buffer.from(hex, "hex");
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        clientSocket.write(bytes.subarray(offset, offset + chunkSize));
      }

      await waitFor(() => received.length === payloads.length, {
        message: "frames delivered",
      });
      assert.deepEqual(
        received,
        payloads.map((payload) => JSON.parse(payload))
      );
    });
  }
}

test("fixture streams use only the documented keys, with payloads spelled the way JSON.stringify spells them", () => {
  assert.deepEqual(Object.keys(fixtures), ["streams"]);
  assert.ok(fixtures.streams.length > 0, "streams");
  for (const stream of fixtures.streams) {
    const { name, payloads } = stream;
    assert.deepEqual(
      Object.keys(stream).toSorted(),
      ["hex", "name", "payloads"],
      name
    );
    assert.ok(payloads.length > 0, `${name}: payloads`);
    for (const payload of payloads) {
      assert.equal(JSON.stringify(JSON.parse(payload)), payload, name);
    }
  }
});
