# Architecture

How the embedded backend runs, how React Native talks to it, and what happens
when it starts, stops and fails. Other topics have their own documents:
[`BUILD.md`](./BUILD.md) (building, packaging and loading the backend and its
native addons), [`KEY-STORAGE.md`](./KEY-STORAGE.md) (where the keys are
stored), [`SENTRY.md`](./SENTRY.md) (telemetry),
[`DECISIONS.md`](./DECISIONS.md) (decision records, starting with the choice
of runtime) and the [README](../README.md) (what a host app must do).

## Process model

Node.js runs the code in `backend/`, which builds a `MapeoManager` from
`@comapeo/core`. Native code (Kotlin, Swift) starts Node and passes messages
between it and React Native over two Unix domain sockets (sockets addressed by
a file path, usable only on the same device). Three facts shape everything
else:

- **Native code starts Node, not JS.** The backend can be running before React
  Native has loaded, and on Android when no React Native is running at all.
- **Node can start once per OS process.** The runtime
  ([nodejs-mobile](https://github.com/digidem/nodejs-mobile)) cannot be
  started a second time in the same process. A new backend always means a new
  process.
- **`process.exit()` ends the whole OS process.** The runtime implements it
  with the C library's `exit()`, so the call that started Node never returns.
  On Android this ends the service process. On iOS it ends the app.

```
Android
  main app process                            :ComapeoCore process
  ┌────────────────────────────┐              ┌────────────────────────────────┐
  │ React Native JS            │              │ ComapeoCoreService             │
  │   comapeo.*, state         │              │   (foreground service)         │
  │ ComapeoCoreModule.kt       │              │ NodeJSService.kt               │
  │   RPC client ──────────────┼ comapeo.sock ┼──► Node thread: backend/       │
  │   control client (listens) ┼ control.sock ┼──►   ▲                         │
  └────────────────────────────┘              │      │ control.sock            │
                                              │   control client               │
                                              │   (sends init, shutdown)       │
                                              └────────────────────────────────┘

iOS
  app process
  ┌────────────────────────────────────────────────────────────────────────────┐
  │ React Native JS: comapeo.*, state                                          │
  │ ComapeoCoreModule.swift   RPC client     ── comapeo.sock ──►  Node thread: │
  │ NodeJSService.swift       control client ── control.sock ──►  backend/     │
  └────────────────────────────────────────────────────────────────────────────┘
```

### Android: a separate process

Node runs in its own OS process, named `:ComapeoCore` by the
`android:process` attribute in `android/src/main/AndroidManifest.xml`. That
process hosts `ComapeoCoreService`, a foreground service: a service that shows
a permanent notification, which Android keeps running while the app is in the
background. The service owns one `NodeJSService`, which runs Node on a
background thread through JNI, the interface Kotlin uses to call C++
(`android/src/main/cpp/jni-bridge.cpp`).

The main app process hosts React Native and `ComapeoCoreModule`. It holds two
socket clients: one for RPC and one that only listens on the control socket.
It cannot read the service's state directly, so it works the state out from
what it hears (see [Lifecycle and state](#lifecycle-and-state)).

Android creates the host's `Application` object in every process. The config
plugin (`app.plugin.js`) adds a check to the host's `MainApplication.onCreate`
so React Native is not initialised in `:ComapeoCore`; `ComapeoProcessGuard`
holds the detection.

### iOS: a thread in the app

Node runs on a dedicated thread inside the app process, owned by the static
`AppLifecycleDelegate.nodeService`. `applicationDidBecomeActive` calls
`start()` each time the app comes to the foreground and only the first call
does anything, so Node does not start for a launch that stays in the
background. It keeps running when the app is backgrounded. The only stop is
in `applicationWillTerminate`, which iOS rarely calls.

**The HTTP servers stop listening in the background.** iOS can take away the
listening TCP sockets of a suspended app (an app in the background that iOS
has paused; see
[TN2277](https://developer.apple.com/library/archive/technotes/tn2277/_index.html)).
The process and the Unix sockets survive, but the servers would refuse every
connection after the app returned. So `AppLifecycleDelegate` sends a
`background` frame on `applicationDidEnterBackground` and a `foreground` frame
on `applicationWillEnterForeground`, and `backend/lib/listener-lifecycle.js`
closes and reopens the listeners of core's blob and icon server and of the map
server (its loopback and peer-sharing ports):

- While backgrounded, requests and transfers already in progress carry on.
  Idle keep-alive connections are closed and new connections are refused.
- `foreground` listens again on the same ports, so URLs that JS holds stay
  valid. It also rebinds a server that only started listening after the app
  was backgrounded.
- If another process took a port in the meantime, the server moves to a
  random port and the backend reports a warning to Sentry. Nothing tells JS:
  blob and icon URLs it already holds point at the old port.
  `mapServer.getBaseUrl()` returns the new one.
- Once `shutdown` arrives, later `background` and `foreground` frames are
  ignored, so a closing server is never reopened.

Core's peer-discovery server (the TCP server other devices connect to for
sync) is a separate listener and is not handled here.

### Where files live

| | Android | iOS |
|---|---|---|
| Backend data | the app's `filesDir` | `Application Support/comapeo` |
| Socket files | `filesDir` | the app's `tmp` directory (`/tmp/comapeo-<pid>` on the simulator) |
| Backend bundle | copied from the APK to `filesDir/nodejs-project` when the APK changes | read in place from the app bundle |

A socket path can be at most 104 bytes on iOS, which is why the sockets are
in `tmp`.

## The two sockets

Node creates both sockets and native code connects to them. Every message on
either socket is a 4-byte little-endian length followed by that many bytes of
UTF-8 JSON (`backend/lib/message-port.js`, `NodeJSIPC.kt`, `NodeJSIPC.swift`).

**`comapeo.sock`** carries RPC between the `@comapeo/ipc` servers in
`backend/lib/comapeo-rpc.js` (`createComapeoCoreServer`,
`createComapeoServicesServer`) and the `comapeo` and `comapeoServicesClient`
clients in `src/ComapeoCoreModule.ts`. Native code only passes the JSON
strings through. Node opens this socket after `MapeoManager` exists, so the
native client keeps trying until it appears: on Android every 50 ms for up to
30 s, on iOS by waiting up to 30 s for the file and then making five attempts.
Messages sent before the connection exists are queued.

Each JS context gets its own connection, and a reload closes the old one. The
backend creates its RPC servers per connection and closes them when the
connection closes, which is what frees the old context's subscriptions.

**`control.sock`** carries everything else. Node opens it first, because
native must send the root key before `MapeoManager` can be built. The server
is `SimpleRpcServer` in `backend/lib/simple-rpc.js`; the native parsers are
`ControlFrame.kt` and `ControlFrame.swift`, which are the authoritative list
of frame types. A type the parser does not know is treated as malformed, so a
new frame type must be added to both parsers.

| `type` | Direction | Meaning |
|---|---|---|
| `started` | Node → all | Control socket open; waiting for `init`. |
| `init` | native → Node | `rootKey`, and `masterKey` if native has one cached. Only the first `init` counts. |
| `master-key` | Node → sender of `init` | The master key Node has just derived, for native to cache. |
| `ready` | Node → all | `MapeoManager` built and `comapeo.sock` open. |
| `stopping` | Node → all | Graceful shutdown has begun. |
| `error` | Node → all | Fatal error: `phase` and `message`. Node exits about 100 ms later. |
| `sentry-event`, `sentry-envelope` | Node → all | Backend telemetry for the native Sentry SDK (see [`SENTRY.md`](./SENTRY.md)). |
| `shutdown` | native → Node | Close everything and let Node exit. |
| `error-native` | native → Node | Native has failed (root key, startup timeout). Node re-sends it as `error` and exits. |
| `background`, `foreground` | native → Node | iOS only. The app has entered the background, or is about to return. Node closes and reopens its HTTP listeners (see [iOS: a thread in the app](#ios-a-thread-in-the-app)). |

On Android two clients connect: the service, which sends `init` and
`shutdown`, and the main app process, which only listens. `master-key`
therefore goes only to the connection that sent `init`, so the main app
process never receives the key.

A client that connects late still learns the current state. On each new
connection the server re-sends `started` and `ready` if they have happened,
the last `stopping` or `error`, and up to 100 recent Sentry frames. The
Android main app process can connect at any point, for example after a JS
reload when the backend is already `ready`; without the re-send it would
never hear it.

## Boot handshake

```
   Native                                         Node (backend/)
     │  delete old socket files, start Node ─────────►│
     │                                                │ loader.mjs: Sentry (optional)
     │                                                │ index.js: listen on control.sock
     │◄──────────────────────────── {type:"started"} ─│
     │ load root key (+ cached master key)            │
     │─ {type:"init", rootKey, masterKey?} ──────────►│
     │                                                │ validate, build KeyManager
     │◄──────────────── {type:"master-key"} (if derived)
     │ cache master key                               │ build MapeoManager
     │                                                │ start HTTP servers
     │                                                │ listen on comapeo.sock
     │◄────────────────────────────── {type:"ready"} ─│
     │ state: STARTED                                 │
```

1. **Native starts Node.** It deletes any socket files left by an earlier
   process, sets environment variables Node reads at start-up (the compile
   cache directory; `TMPDIR` on Android; `NATIVE_LIB_DIR` on iOS), and runs
   `loader.mjs` with the two socket paths, the storage directory, an optional
   default-config path and an optional map style URL, followed by `--sentry*`
   flags. On Android it first copies the bundle out of the APK if the APK has
   changed since the last copy.
2. **Node opens the control socket.** `backend/loader.mjs` initialises Sentry
   if a DSN was passed, then imports `backend/index.js`, which listens on
   `control.sock` and sends `started`.
3. **Native sends the keys.** On `started`, `NodeJSService` reads the root key
   from the platform store, creating it on first launch, and sends `init`.
4. **Node builds the manager.** It validates `init`, builds one `KeyManager`,
   then `MapeoManager`. It starts two local HTTP servers (core's blob and
   icon server, and `@comapeo/map-server`); a failure in either does not stop
   the boot. It then listens on `comapeo.sock` and sends `ready`.

The state is `STARTING` from step 1 and `STARTED` after `ready`. A 30 s timer
in `NodeJSService` covers the whole sequence (see [Timeouts](#timeouts)).

### How the keys travel

`init` carries `rootKey`, the device's identity (16 bytes, base64, required),
and optionally `masterKey`, the 32-byte key derived from it. The derivation is
slow on low-end phones, so native caches the result and sends it when it has
one. A missing or malformed `rootKey` fails the boot with phase `init`; a
malformed `masterKey` is dropped and the backend derives it again. When the
backend has derived the key it sends it back in a `master-key` frame, before
building the manager, for native to cache.

Native owns the root key because Node starts without JS, so there may be
nobody in JS to ask. Storage, validation and the cache are covered in
[`KEY-STORAGE.md`](./KEY-STORAGE.md); why the keys cross the socket and are
not passed as arguments is in
[`DECISIONS.md`](./DECISIONS.md#keys-are-sent-over-the-control-socket-not-in-arguments).

## Lifecycle and state

JS sees one of five states, `STOPPED`, `STARTING`, `STARTED`, `STOPPING` or
`ERROR` (`ComapeoState` in `src/ComapeoCore.types.ts`), through
`state.getState()` and the `stateChange` event. When the state is `ERROR` the
event also carries `errorPhase` and `errorMessage`. The two platforms reach
that state by different routes.

### In the process that runs Node

`NodeJSService` (Kotlin and Swift) does not store the state. It recomputes it
from three inputs each time one of them changes:

- **Node runtime**: not running, running, or exited (with whether the exit was
  expected).
- **Backend state**: what the control frames have said so far (`started`,
  `ready`, `stopping`, `error`), or an error that native set itself.
- **Stop requested**: whether native has asked Node to shut down.

The rules, in `deriveLifecycleState` (`LifecycleStateDerivation.kt`) and
`NodeJSService.deriveState` (Swift). The first match wins:

| # | Condition | State |
|---|---|---|
| 1 | Backend state is an error | `ERROR` |
| 2 | Node exited and nobody had asked it to | `ERROR` |
| 3 | Stop requested | `STOPPING` while Node is running, otherwise `STOPPED` |
| 4 | Backend sent `stopping` | `STOPPING` |
| 5 | Backend sent `ready` | `STARTED` |
| 6 | Node is running, or backend sent `started` | `STARTING` |
| 7 | Otherwise | `STOPPED` |

"Node exited" means the call that started Node returned, which happens only
when Node's event loop empties. A crash or a `process.exit()` ends the process
instead, so rule 2 does not see them.

`ERROR` is final for a `NodeJSService`: `start()` and `stop()` both refuse to
run from it.

### What JS sees on iOS

`ComapeoCoreModule.swift` reads the service's state directly and forwards each
change as a `stateChange` event. `getLastError()` returns the service's last
error.

### What JS sees on Android

The main app process cannot read the service's state. `ComapeoCoreModule.kt`
keeps its own state, set by two things: the frames on its control connection,
and the state of that connection.

| Input | JS state |
|---|---|
| `started` frame, or the client starts connecting | `STARTING` |
| `ready` frame | `STARTED` |
| `stopping` frame, or the client starts disconnecting | `STOPPING` |
| `error` frame | `ERROR`, with the frame's phase and message |
| Disconnected while `STARTING` or `STARTED` | `ERROR`, phase `node-runtime-unexpected` |
| Disconnected while `STOPPING` or `STOPPED` | `STOPPED` |
| Disconnected while `ERROR` | no change |
| The client fails, for example it could not connect within 30 s | `ERROR`, phase `ipc` |

Three consequences:

- The state is `STARTING` from the moment the module loads, because the
  client starts connecting at once.
- "Starts disconnecting" is a short-lived step that the module may or may not
  observe before "disconnected". When it does, a socket that closes passes
  through `STOPPING` to `STOPPED` whatever the state was before, including
  `ERROR`.
- `getLastError()` is cleared whenever the state leaves `ERROR`. Read the
  error in the `stateChange` listener, not later.

The module reconnects both clients each time the activity returns to the
foreground. A JS reload creates new clients. Nothing else reconnects the
control client.

### Frames native cannot read

A control frame that is not JSON, or has a `type` the parser does not know,
does not change the state. The module emits a `messageerror` event on `state`
instead, with a description wrapped in an `Error`. On Android the event comes
from the main app process's own control connection; the service only logs the
frame.

## Errors

An `ERROR` carries an `errorPhase` that says where the failure happened. The
strings are set in `backend/index.js` (`withPhase`, `handleFatal`),
`NodeJSService.kt`, `NodeJSService.swift` and `ComapeoCoreModule.kt`; those
files are authoritative.

| `errorPhase` | Set by | Meaning |
|---|---|---|
| `listen-control`, `init`, `construct`, `boot` | backend | A boot step failed: opening the control socket; a bad `init` frame; building the key manager, the manager or the RPC socket; anything else during boot. |
| `runtime` | backend | An uncaught exception or unhandled promise rejection. |
| `rootkey` | native | The root key could not be loaded. |
| `starting-timeout` | native | No `ready` within 30 s. |
| `extract-assets`, `node-runtime` | native | The bundle could not be copied (Android), or Node could not be started. |
| `shutdown-timeout` | native, iOS | Node did not exit within the stop timeout. |
| `node-runtime-unexpected` | native | Node stopped, or on Android the control socket closed, without a stop being announced. |
| `ipc` | Android main app process | Its control client failed. |

**Backend errors.** A boot failure, an uncaught exception and an unhandled
promise rejection anywhere in the backend, `@comapeo/core` included, all go to
`handleFatal`. It sends an `error` frame to every control client, waits 100 ms
for the frame and any Sentry event to leave, and calls `process.exit(1)`.

**Native errors.** If native cannot load the root key, or the backend does not
reach `ready` in 30 s, `NodeJSService` sets `ERROR` itself and sends
`error-native` to Node. The backend treats that as a fatal error of its own:
it sends `error` to every client and exits, with the result in the table
below. On Android this is how the main app process learns the real phase. If
the frame cannot be delivered, the native side is in `ERROR` while Node is
still running.

A failure before Node exists (copying the bundle on Android, a missing
`loader.mjs` on iOS) has no backend to relay it. On Android the main app
process then sees no frame at all and reports `ipc` when its 30 s connection
attempt runs out.

**What happens next** depends on the platform:

| Event | Android | iOS |
|---|---|---|
| Backend fatal error (`process.exit(1)`) | The `:ComapeoCore` process ends. The service was not stopped, so Android starts it again in a new process (see [Android service lifecycle](#android-service-lifecycle)). | The app process ends. |
| `ERROR` with Node still running | The service stops itself after 3 s and its process ends. The next activity resume or pause starts a new one. | The service stays in `ERROR` until the app is relaunched. |
| The OS kills the process | Android starts the service again. JS sees the control socket close. | The app is gone. |

On Android the main app process does not see a restarted backend until its
control client reconnects (see
[What JS sees on Android](#what-js-sees-on-android)).

In no case can the backend be restarted inside the same process, and the JS
API has no start, stop or restart call. What a host app can do about `ERROR`
is in the README under "Recovering from ERROR".

## Android service lifecycle

**Starting.** `ComapeoCoreReactActivityLifecycleListener` sends the service an
intent (Android's message for starting a component) on every activity
`onResume` and `onPause`, carrying the current notification wording. Both do
the same thing in `ComapeoCoreService`: call `startForeground`, then start
Node if this process has not started it yet.

`startForeground` runs before anything slow. Android gives a service a few
seconds from process start to call it, and loading the Node library is slow,
so `NodeJSService` is built only afterwards. The same deadline is why React
Native is not initialised in this process. If `startForeground` throws (the
start came from the background and Android refused it, or a permission is
missing), the service reports it and stops without starting Node.

The service type is `connectedDevice`, Android's type for exchanging data
with devices on the local network. The manifest declares its permissions;
what the host app must add is in the README under "Android foreground
service".

**Restarting.** `onStartCommand` returns `START_STICKY`. If the process dies
while the service is started, Android starts the service again with a null
intent and the backend boots in a new process. That covers a low-memory kill
and a backend fatal error. It does not apply once the service has called
`stopSelf()`.

A backend fatal ends the process through libc `exit()` (Android records
`EXIT_SELF`, status 1), so none of the service's teardown runs: no
`onDestroy`, no Sentry flush. Android restarts the service about 1 s later.
If each new process dies within about a minute, the delay grows to 4, 16, 64
and 256 s; any activity pause or resume starts the service at once and resets
it to 1 s. A backend that fails on every boot therefore loops with no limit of
our own. In the background, a restart due more than about 60 s out is dropped
when Android stops the idle app's service. In the main app process the state
usually goes `ERROR` → `STOPPING` → `STOPPED`, clearing the error, and stays
`STOPPED` although the restarted backend is running within 2 to 8 s and RPC
calls work again.

**Stopping.** Every `onDestroy` ends the process, because Node cannot be
started in it again. The order is: send `shutdown`, wait up to 10 s for the
Node thread to return, flush Sentry for up to 2 s, then
`Process.killProcess`. The service stops itself when the Node thread returns,
when starting fails, and on `ERROR` (below). Nothing in production sends the
`STOP` action; only the tests do. The notification has no Stop button and the
module does nothing when the user swipes the app away.

**Stopping itself on `ERROR`.** A service in `ERROR` whose Node is still
running would hold its process, and the control socket, open for ever. So
`ComapeoCoreService.onNodeStateChange` waits `SELF_TERMINATE_GRACE_MS` (3 s)
and then calls `stopSelf()`, which leads to `onDestroy` above. The wait lets
an `error` frame reach the main app process first. Because the service
stopped itself, Android does not restart it; the next `onResume` or `onPause`
does.

**Socket files.** The two socket file names are fixed, so successive
processes share them. Only a starting `NodeJSService` deletes them, before
Node binds. Shutdown never does: a process on its way out could otherwise
delete sockets that its replacement has already created.

**Known issues**, seen on a device and not yet fixed:

- A `STOP` followed within milliseconds by a start intent reaches the same
  service instance before `onDestroy`, and the process crashes with
  `IllegalStateException: Cannot start NodeJS service from state STARTED`.
  The backend gets no `shutdown` frame.
- A start intent that arrives after `onDestroy` but before the process ends
  creates a new service instance in the same process, which starts Node a
  second time; nodejs-mobile aborts on an assertion.
- The main app process reconnects its control client only when the activity
  enters the foreground, so its state can stay `STOPPED` while a backend is
  running.

## Timeouts

Every wait in the lifecycle is bounded by one of these.

| Where | Value | On expiry |
|---|---|---|
| Startup timer, `NodeJSService` (both platforms) | 30 s in `STARTING` | `ERROR` with phase `starting-timeout`; sends `error-native` |
| Android socket connect, `connectWithRetry` in `NodeJSIPC.kt` | 30 s, retry every 50 ms | Client error. The main app process reports `ERROR`, phase `ipc` |
| iOS socket connect, `NodeJSIPC.swift` | 30 s waiting for the file, then 5 attempts over about 1.5 s | Client error. The module's RPC client retries on the next foreground |
| Android wait for the control client to exist before sending `error-native` | 2 s | Frame dropped; the service is still in `ERROR` |
| Android stop on `ERROR`, `SELF_TERMINATE_GRACE_MS` | 3 s | Service stops itself |
| Android shutdown in `onDestroy` | 10 s | Process killed without waiting further |
| iOS `stop(timeout:)` | 5 s from `applicationWillTerminate` (default 10 s) | `ERROR` with phase `shutdown-timeout` |
| Backend `handleFatal` | 100 ms | `process.exit(1)` |
| Backend `ServerHelper.listen` when the socket path is in use | one retry after 1 s | A second failure is fatal, with phase `runtime` |
| RPC call, `RPC_TIMEOUT_MS` in `src/ComapeoCoreModule.ts` | 30 s from the call, so calls made during a cold start can wait for the boot; none for `$member.invite`, which waits for the invitee | The call rejects with `RPC_TIMEOUT` |

Two waits have no timer of their own and rely on the ones above:

- The backend waits for `init` without a limit. The startup timer ends that
  wait by sending `error-native`.
- After `shutdown`, the backend closes its servers and the manager but does
  not call `process.exit()`. Node returns only when nothing is left on its
  event loop, so anything still open holds the thread until the native stop
  timeout.

## Telemetry

Sentry is optional and is documented in [`SENTRY.md`](./SENTRY.md). The only
part that touches this design is that backend telemetry travels over
`control.sock` as `sentry-event` and `sentry-envelope` frames.

## Code map

One line per tracked file of the module itself: `src/`, `backend/`,
`android/` and `ios/`. The build scripts in `scripts/` are described in
[`BUILD.md`](./BUILD.md), and the test apps in `apps/` in
[`TESTING.md`](./TESTING.md). Generated directories
(`android/src/main/assets/`, `android/src/main/jniLibs/`, `ios/Frameworks/`,
`ios/nodejs-project/`, `src/version.ts`) are not tracked; see `BUILD.md`.

### Repository root

- `app.plugin.js`: Expo config plugin. Writes Sentry and map settings into the native projects, copies the default config, adds the process guard and the network exceptions.
- `expo-module.config.json`: tells Expo which native classes to load on each platform.

### `src/` (React Native side)

- `index.ts`: the public exports.
- `ComapeoCoreModule.ts`: loads the native module; the message port over it; `comapeo`, `comapeoServicesClient`, `state`; notification helpers; native Sentry preference wrappers.
- `ComapeoCore.types.ts`: public types, including `ComapeoState`.
- `sentry.ts`: the `/sentry` entry point: `initSentry` and the preference API.
- `sentry-metrics.ts`: metric wrappers for the RN side.
- `sentry-scrub.ts`: removes private data from events before they are sent.
- `sentry-tags.ts`: Sentry tag keys.
- `cli/upload-sourcemaps.ts`: `comapeo-rn-upload-sourcemaps`, uploads the backend sourcemaps to Sentry.
- `cli/symbolicate.ts`: `comapeo-rn-symbolicate`, maps a backend stack trace to source positions.
- `__tests__/*.test.js`: Jest unit tests.

### `backend/` (runs in Node)

- `loader.mjs`: entry point. Parses flags, initialises Sentry if asked, imports `index.js`.
- `index.js`: the boot sequence, the control-frame handlers, `handleFatal`.
- `before-send.js`: removes private data from backend events and metrics.
- `lib/server-helper.js`: promise wrappers for listening on and closing a socket server.
- `lib/simple-rpc.js`: `SimpleRpcServer`, the control-socket server and its re-send rules.
- `lib/comapeo-rpc.js`: `ComapeoRpc`, the RPC socket server.
- `lib/message-port.js`: `SocketMessagePort`, framing over a socket with a `MessagePort` shape.
- `lib/parse-init.js`: validates the `init` frame.
- `lib/create-key-manager.js`: builds the `KeyManager`, deriving the master key if none was sent.
- `lib/master-key-frame.js`: encodes the `master-key` frame.
- `lib/create-comapeo.js`: builds the `MapeoManager`.
- `lib/create-map-server.js`: builds the `@comapeo/map-server` instance.
- `lib/listener-lifecycle.js`: closes the HTTP listeners on `background` and reopens them on `foreground` (iOS).
- `lib/default-online-style-url.js`: the map style used when the host sets none.
- `lib/compile-cache.js`: writes V8's code cache to disk after `ready`.
- `lib/sentry.js`: Sentry adapter: flag definitions, boot trace, spans, the RPC hook, captures.
- `lib/sentry-init.js`: imports and starts the Sentry SDK; loaded only when a DSN is set.
- `lib/sentry-frame.js`: turns a Sentry envelope into a control frame.
- `lib/metrics.js`: backend metric names and wrappers.
- `lib/sync-observer.js`: sync-session telemetry.
- `lib/node-resources.js`: adds memory and storage figures to backend events.
- `lib/node-rs-crc32-shim.js`, `lib/undici-shim.js`: replacements swapped in at bundle time.
- `lib/*.test.mjs`, `lib/test-helpers.mjs`: `node --test` unit tests and their helpers.
- `rolldown.config.ts`: the bundle configuration.
- `rollup-plugins/rollup-plugin-addon-loader.js`: rewrites native-addon loads to `__loadAddon`.
- `rollup-plugins/rollup-plugin-sentry-debug-ids.js`: stamps debug IDs and moves sourcemaps out of the app assets.
- `package.json`, `tsconfig.json`, `.npmrc`, `types/`, `patches/`: the backend's own npm project, type stubs and one dependency patch.
- `README.md`: why each backend dependency is pinned or patched.

### `android/src/main/`

- `AndroidManifest.xml`: permissions, the `:ComapeoCore` service, backup exclusions.
- `cpp/jni-bridge.cpp`: JNI bridge: sets environment variables, starts Node, sends its output to logcat (Android's system log).
- `cpp/log.cpp`, `cpp/log.h`: logcat helper for the bridge.
- `res/`: notification icon and text (en, es, pt), and the backup rules that exclude the key file.
- `java/com/comapeo/core/ComapeoCoreModule.kt`: the Expo module in the main app process: socket clients, JS-visible state, native functions.
- `…/ComapeoCorePackage.kt`: registers the two lifecycle listeners with Expo.
- `…/ComapeoCoreReactActivityLifecycleListener.kt`: sends the service an intent on activity resume and pause.
- `…/ComapeoCoreApplicationLifecycleListener.kt`: main-process start-up: reports why the process last exited.
- `…/ComapeoCoreService.kt`: the foreground service: notification, start, stop, stopping itself on `ERROR`.
- `…/NodeJSService.kt`: runs Node, drives the handshake, derives the state.
- `…/NodeJSIPC.kt`: framed socket client with retry.
- `…/ControlFrame.kt`: control-frame parser.
- `…/LifecycleStateDerivation.kt`: the state rules.
- `…/Actions.kt`: the intent actions the service accepts.
- `…/ComapeoProcessGuard.kt`: detects the `:ComapeoCore` process.
- `…/ProcessNames.kt`: current process name.
- `…/RootKeyStore.kt`: root key storage and the master-key cache.
- `…/LegacyRootKeyDecoder.kt`: reads the root key written by the previous app.
- `…/MasterKeyFrame.kt`: validates an incoming `master-key` frame.
- `…/ServiceNotificationContent.kt`: the host's notification wording, stored and passed in intents.
- `…/ComapeoPrefs.kt`: stored user preferences (the Sentry switches).
- `…/log.kt`: logging helpers (logcat plus Sentry).
- `…/SentryConfig.kt`: reads the Sentry settings the plugin wrote.
- `…/SentryFgsBridge.kt`: the Sentry SDK in the service process.
- `…/SentryTags.kt`: Sentry tag keys and breadcrumb categories.
- `…/SentryScopeTier.kt`: trims event fields to the user's privacy tier.
- `…/SentryMetricScrub.kt`: drops metrics that carry forbidden attributes.
- `…/SentryUserId.kt`: derives the Sentry user id.
- `…/DeviceTags.kt`: low/mid/high device class for metrics.
- `…/ExitReasonsCollector.kt`, `…/ExitReasonTags.kt`: report why the process last exited.
- `…/BackgroundAnchors.kt`: timestamps used by the exit reports.

JVM tests are in `android/src/test/`, on-device tests in
`android/src/androidTest/`.

### `ios/`

- `ComapeoCore.podspec`: the CocoaPods spec the host app builds from.
- `Package.swift`, `Package.resolved`: a Swift package used only to run `Tests/` on macOS.
- `NodeMobile.xcframework/`: headers and metadata for the Node runtime; the binary is downloaded.
- `NodeMobileBridge.h`, `NodeMobileBridge.mm`: starts Node from Swift.
- `AppLifecycleDelegate.swift`: owns `nodeService`; starts Node on foreground, sends `background` and `foreground`, stops Node on terminate.
- `ComapeoCoreModule.swift`: the Expo module: RPC socket client, state events, native functions.
- `NodeJSService.swift`: runs Node, drives the handshake, derives the state.
- `NodeJSIPC.swift`: framed socket client with retry.
- `ControlFrame.swift`: control-frame parser.
- `RootKeyStore.swift`: root key storage and the master-key cache.
- `ComapeoPrefs.swift`: stored user preferences (the Sentry switches).
- `Log.swift`: logging helpers (`os_log` plus Sentry).
- `SentryConfig.swift`: reads the Sentry settings the plugin wrote.
- `SentryNativeBridge.swift`: the Sentry SDK calls.
- `SentryTags.swift`: Sentry tag keys and breadcrumb categories.
- `SentryScopeTier.swift`: trims event fields to the user's privacy tier.
- `SentryMetricScrub.swift`: drops metrics that carry forbidden attributes.
- `SentryUserId.swift`: derives the Sentry user id.
- `DeviceTags.swift`: low/mid/high device class for metrics.
- `AppExitMetricsCollector.swift`: reports app exits from MetricKit (Apple's on-device metrics framework).
- `Tests/`: Swift package tests, with mock backends in `Tests/Helpers/`.

## Why it is built this way

The reasons for the separate Android process, the two sockets, the key
handshake and the main app process's second control connection are recorded
in [`DECISIONS.md`](./DECISIONS.md).

Open issues propose changing parts of this design: #242 (socket pairs on
iOS), #243 (keys through a native addon), #244 (telemetry through the addon)
and #245 (retire the control socket on Android).
