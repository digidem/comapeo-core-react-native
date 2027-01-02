import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";

import { parseInit } from "./parse-init.js";

// What parseInit accepts and refuses is checked against the shared fixtures
// in control-frames.test.mjs.
test("keeps key material out of the warning message", () => {
  const rootKey = Buffer.alloc(16, 3).toString("base64");
  const validMasterKey = Buffer.alloc(32, 4).toString("base64");
  const masterKey = `${validMasterKey}extra`;

  const result = parseInit({ type: "init", rootKey, masterKey });

  // `=== false`, not `!ok`: truthiness doesn't narrow a JSDoc union.
  if (result.ok === false) assert.fail(result.error.message);
  const warning = result.masterKeyWarning?.message ?? "";
  assert.ok(!warning.includes(masterKey));
  assert.ok(!warning.includes(validMasterKey.slice(0, 8)));
});
