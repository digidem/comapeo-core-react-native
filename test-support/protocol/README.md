# Control-socket protocol fixtures

Examples of every frame that crosses `control.sock`, read by the tests in all
three languages.

| Tests | Frames it sends | Frames it receives | Framing |
|---|---|---|---|
| Backend: `backend/lib/control-frames.test.mjs`, `wire-framing.test.mjs` | yes | yes | yes |
| Swift: `ios/Tests/ControlFrameFixtureTests.swift`, `WireFramingFixtureTests.swift` | yes | yes | yes |
| Kotlin: `android/src/test/.../ControlFrameFixturesTest.kt` | no | yes | no |

Add or change a frame here first. The tests then fail until the code agrees,
or until the difference is written down in the fixture. The exception is
Android, where only parsing is checked: the frames Android sends and its
framing are built inside the service, out of reach of a JVM test, so a change
there fails no fixture test. The instrumented `NodeJSIPCTest` checks the
framing on an emulator with cases of its own.

## `control-frames.json`

`types` lists the frame types in each direction. `nodeToNative` and
`nativeToNode` hold the cases. Every case has:

- `name`: unique within its list.
- `frame`: the frame as JSON, or `raw`: its text, for input that is not JSON.
- `sent`: `true` when the sending side really produces this frame. The other
  cases exist only to pin how the receiving side treats bad input.
- `from`: the input the sender builds a `sent` frame from (key bytes as hex, a
  Sentry envelope, an error's phase and message).
- `note`: why the case is there. Required when the sides disagree, and then
  it says which behaviour is intended, or "undecided".

A key the tests do not know fails them, so a misspelt key cannot drop a case.

A `nodeToNative` case says what the native parsers make of the frame:

- `decoded`: either the parsed frame (`{ "type": "error", "phase": …,
  "message": … }`) or `{ "malformed": "<text the detail contains>" }`.
- `decodedKotlin` and `decodedSwift` replace `decoded` where the two parsers
  give different answers today.
- `acceptedKeyHex`, on `master-key` cases that parse: the 32 bytes native
  caches, or `null` when the key check drops the frame.

The Kotlin tests run on the JVM with the `org.json` library, which differs
from Android's for a JSON `null` (Android's `optString` returns the text
`null`) and for duplicate keys. Do not add cases that depend on either.

A `nativeToNode` case says what the backend does with the frame, in `node`:

| `outcome` | Meaning |
|---|---|
| `init` | Boot continues with `rootKeyHex`, plus `masterKeyHex` when the cached key is used or `masterKeyWarning` when it is dropped. `derivesMasterKeyHex` is the key the backend sends back in a `master-key` frame. |
| `fatal` | The backend sends an `error` frame with this `phase` and a message containing `message`, then exits 1. |
| `stopping` | The backend sends `stopping` and exits 0. |
| `ignored` | No frame is sent and the backend carries on. |
| `messageerror` | The text is not JSON; the connection stays open and nothing is sent. |

## `wire-framing.json`

Each stream pairs `payloads` (frame texts, in order) with `hex`: the exact
bytes on the socket, each payload preceded by its byte length as a 4-byte
little-endian integer.
