/**
 * Shared scrubber test cases, exercised against BOTH copies of the mirrored
 * scrubber — `src/sentry-scrub.ts` (RN, via jest) and `backend/before-send.js`
 * (Node, via node:test). Importing one table into both suites is what keeps the
 * two regex lists from drifting: a change to one copy that isn't mirrored fails
 * here. Pure data only (no test framework) so either runner can consume it.
 */

// 32-byte keypair public key (43 base64url chars).
export const BASE64_43 = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
// ~52-char z-base-32 project id.
export const ZBASE32_52 =
  "ybybybybybybybybybybybybybybybybybybybybybybybybybyb";
// 16-byte rootkey in the wire format `backend/index.js` enforces:
// 22 base64 chars + `==` (base64 of the ASCII bytes "0123456789abcdef").
export const ROOTKEY_PADDED = "MDEyMzQ1Njc4OWFiY2RlZg==";
// 32-byte master key in the wire format `backend/index.js` enforces:
// 43 base64 chars + `=`.
export const MASTERKEY_PADDED = "vtQ1DElgJHJNUFkuss1PYbMzPqhxxJX2Ok9oeu1n+Cw=";
// The same key hex-encoded — the shape the native stores and logs use.
export const MASTERKEY_HEX =
  "bed4350c496024724d50592eb2cd4f61b3333ea871c495f63a4f687aed67f82c";

/** `scrubString(input)` must equal `expect`. */
export const scrubStringCases = [
  { name: "rootKey marker (no delimiter) → whole value redacted", input: "rootKey=aGVsbG8td29ybGQtMTIzNA", expect: "[redacted]" },
  { name: "latitude marker redacted", input: "latitude: -12.345", expect: "[redacted]" },
  { name: "lng marker redacted", input: "lng=120.5", expect: "[redacted]" },
  // `lon` is the field name @comapeo/schema observations actually use.
  { name: "lon marker redacted", input: "lon=-55.1234", expect: "[redacted]" },
  // JSON-stringified coordinates: the closing quote sits between key and
  // separator (`"lat":`), which the pre-quote-handling regex missed.
  { name: "JSON-serialized coordinates redacted", input: '{"lat":-12.345,"lon":55.2}', expect: '{"[redacted],"[redacted]}' },
  // Greedy-regex regression: the value stops at the first field delimiter, so
  // co-located fields in a compact string survive.
  { name: "rootKey value stops at comma delimiter", input: "rootKey=abc,method=obs.create,code=500", expect: "[redacted],method=obs.create,code=500" },
  { name: "plain sentence untouched", input: "hello world", expect: "hello world" },
  // Quoted-value forms — the realistic leak shapes. A logged init frame is
  // JSON; a console.warn'd message object is util.inspect-formatted. The
  // marker rule must reach the value through the opening quote.
  { name: "JSON-quoted rootKey value redacted (logged init frame)", input: `{"type":"init","rootKey":"${ROOTKEY_PADDED}"}`, expect: '{"type":"init","[redacted]"}' },
  { name: "util.inspect-quoted rootKey value redacted (logged message object)", input: `{ type: 'init', rootKey: '${ROOTKEY_PADDED}' }`, expect: "{ type: 'init', [redacted]' }" },
  { name: "root_key variant with quoted value redacted", input: `root_key: "${ROOTKEY_PADDED}"`, expect: "[redacted]\"" },
  // The cached master key rides on the same init frame, so it gets the same
  // marker rules — in both the base64 wire form and the hex form native logs.
  { name: "JSON-quoted masterKey value redacted (logged init frame)", input: `{"type":"init","masterKey":"${MASTERKEY_PADDED}"}`, expect: '{"type":"init","[redacted]"}' },
  { name: "init frame with both keys redacted", input: `{"type":"init","rootKey":"${ROOTKEY_PADDED}","masterKey":"${MASTERKEY_PADDED}"}`, expect: '{"type":"init","[redacted]","[redacted]"}' },
  { name: "util.inspect-quoted masterKey value redacted (logged message object)", input: `{ type: 'init', masterKey: '${MASTERKEY_PADDED}' }`, expect: "{ type: 'init', [redacted]' }" },
  { name: "master_key variant with quoted value redacted", input: `master_key: "${MASTERKEY_PADDED}"`, expect: "[redacted]\"" },
  { name: "hex-encoded masterKey value redacted", input: `masterKey=${MASTERKEY_HEX}`, expect: "[redacted]" },
  // In-memory keys are Buffers / Uint8Arrays. Inputs are verbatim Node 24
  // util.inspect, util.format("%o") and JSON.stringify output.
  { name: "util.inspect Buffer rootKey redacted whole", input: "{\n  type: 'init',\n  rootKey: <Buffer 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66>\n}", expect: "{\n  type: 'init',\n  [redacted]\n}" },
  { name: "util.format %o Buffer rootKey redacted whole", input: "init frame { rootKey: <Buffer 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66> }", expect: "init frame { [redacted] }" },
  { name: "JSON Buffer rootKey redacted whole", input: '{"type":"init","rootKey":{"type":"Buffer","data":[48,49,50,51,52,53,54,55,56,57,97,98,99,100,101,102]}}', expect: '{"type":"init","[redacted]}' },
  { name: "util.inspect Uint8Array masterKey redacted whole", input: "{ masterKey: Uint8Array(3) [ 1, 2, 3 ] }", expect: "{ [redacted] }" },
  { name: "multi-line util.inspect Uint8Array masterKey redacted whole", input: "{\n  masterKey: Uint8Array(32) [\n    200, 201, 202, 203, 204, 205,\n    206, 207, 208, 209, 210, 211,\n    212, 213, 214, 215, 216, 217,\n    218, 219, 220, 221, 222, 223,\n    224, 225, 226, 227, 228, 229,\n    230, 231\n  ]\n}", expect: "{\n  [redacted]\n}" },
  { name: "JSON Uint8Array masterKey redacted whole", input: '{"masterKey":{"0":200,"1":201,"2":202,"3":203},"method":"x"}', expect: '{"[redacted],"method":"x"}' },
  // Cut before the closing `>`, `]` or `}` (a truncated log line): redacted to the end.
  { name: "util.inspect Buffer rootKey cut before its closer redacted to the end", input: "{\n  type: 'init',\n  rootKey: <Buffer a1 a2 a3 a4 a5 a6 a7 a8", expect: "{\n  type: 'init',\n  [redacted]" },
  { name: "util.inspect Uint8Array masterKey cut before its closer redacted to the end", input: "{ masterKey: Uint8Array(32) [ 200, 201, 202", expect: "{ [redacted]" },
  { name: "JSON Buffer rootKey cut before its closer redacted to the end", input: '{"type":"init","rootKey":{"type":"Buffer","data":[161,162', expect: '{"type":"init","[redacted]' },
  // Identifiers that only END in the marker: `cachedMasterKey` is a real
  // local in backend/index.js, so a util.inspect'd scope or an error message
  // naming it is a plausible leak shape.
  { name: "prefixed identifier redacted (cachedMasterKey)", input: `cachedMasterKey='${MASTERKEY_PADDED}'`, expect: "[redacted]'" },
  { name: "prefixed identifier redacted (deviceRootKey)", input: `deviceRootKey: "${ROOTKEY_PADDED}"`, expect: "[redacted]\"" },
  // ...but the prefix must not turn every word ending in "key" into a marker.
  { name: "masterkeyboard is not a key marker", input: "masterkeyboard: qwerty", expect: "masterkeyboard: qwerty" },
  // There is deliberately NO value-shape rule for bare (unmarked) tokens —
  // the key only ever exists next to its field name (covered above), and a
  // shape rule would be coupled to one encoding of the value. See the
  // SCRUB_PATTERNS note in src/sentry-scrub.ts.
  { name: "bare base64 token passes through", input: "token bm90LWEtcmVhbC1rZXktMQ done", expect: "token bm90LWEtcmVhbC1rZXktMQ done" },
  { name: `bare padded token passes through (no value-shape rule)`, input: `token ${ROOTKEY_PADDED} done`, expect: `token ${ROOTKEY_PADDED} done` },
  { name: "bare master-key base64 passes through (no value-shape rule)", input: `token ${MASTERKEY_PADDED} done`, expect: `token ${MASTERKEY_PADDED} done` },
  { name: "bare master-key hex passes through (no value-shape rule)", input: `token ${MASTERKEY_HEX} done`, expect: `token ${MASTERKEY_HEX} done` },
  { name: "43-char public key passes through", input: BASE64_43, expect: BASE64_43 },
  { name: "52-char project id passes through", input: ZBASE32_52, expect: ZBASE32_52 },
];

/** `scrubUrlToHost(input)` must equal `expect`. */
export const scrubUrlToHostCases = [
  { name: "absolute URL → scheme + host only", input: "https://cloud.comapeo.app/projects/abc?token=secret", expect: "https://cloud.comapeo.app" },
  { name: "absolute tile URL → host only", input: "https://tiles.example.com/v1/12/34?key=abc", expect: "https://tiles.example.com" },
  // Relative-URL regression: new URL() throws, so drop the query (where the
  // token rides) rather than falling back to a no-op.
  { name: "relative URL drops query token", input: "/v1/projects?access_token=SECRET", expect: "/v1/projects" },
  { name: "relative URL drops fragment", input: "/a/b#frag", expect: "/a/b" },
  { name: "plain non-URL passes through", input: "not a url", expect: "not a url" },
];

/** `isForbiddenMetric(name, attributes)` must equal `expect`. */
export const forbiddenMetricCases = [
  { name: "forbidden tag name in attributes", metricName: "comapeo.x", attributes: { project_id: "p" }, expect: true },
  { name: "forbidden metric name", metricName: "project_id", attributes: { platform: "ios" }, expect: true },
  { name: "lat/lng-shaped tag value", metricName: "comapeo.x", attributes: { coord: "lat=12.34" }, expect: true },
  { name: "lon-shaped tag value", metricName: "comapeo.x", attributes: { coord: "lon=-55.12" }, expect: true },
  // Deliberately no value-shape rule for bare tokens (the `rootkey`
  // tag-NAME ban covers the realistic mistake) — token values pass.
  { name: "43-char token value allowed (no value-shape rule)", metricName: "comapeo.x", attributes: { bucket: BASE64_43 }, expect: false },
  { name: "52-char token value allowed (no value-shape rule)", metricName: "comapeo.x", attributes: { bucket: ZBASE32_52 }, expect: false },
  { name: "rootkey tag NAME drops the metric", metricName: "comapeo.x", attributes: { rootkey: "x" }, expect: true },
  { name: "masterkey tag NAME drops the metric", metricName: "comapeo.x", attributes: { masterkey: "x" }, expect: true },
  { name: "ordinary rpc tags allowed", metricName: "comapeo.rpc.client.duration_ms", attributes: { method: "read.doc", status: "ok", platform: "ios" }, expect: false },
];
