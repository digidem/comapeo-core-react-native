import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";

import { masterKeyFrame } from "./master-key-frame.js";

// The frame's shape is checked against the shared fixtures in
// control-frames.test.mjs.
test("refuses anything that is not a 32-byte Buffer", () => {
  assert.throws(
    () => masterKeyFrame(Buffer.alloc(31)),
    /masterKey must be a 32-byte Buffer/,
  );
  assert.throws(
    () => masterKeyFrame(Buffer.alloc(32).toString("base64")),
    /masterKey must be a 32-byte Buffer/,
  );
});
