# Decisions

Short records of choices the code alone does not explain. Each gives the
decision, when it was made, why, and what was rejected. Decisions about one
topic are kept with that topic, in the "Decisions" section of
[BUILD.md](./BUILD.md#decisions) (build pipeline and addon packaging),
[KEY-STORAGE.md](./KEY-STORAGE.md#decisions) (key storage) and
[SENTRY.md](./SENTRY.md#decisions) (telemetry).

## The runtime is nodejs-mobile

**Decision.** Run the backend on [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile),
a build of Node.js that can be embedded in an Android or iOS app. Reviewed
April 2026.

**Why.** The backend needs three things that run unmodified only on Node:
the hypercore stack's native addons (`sodium-native` and others, built
against Node-API, Node's stable C interface for addons), `better-sqlite3`'s
synchronous API under drizzle, and Fastify, which `MapeoManager` takes for
its blob and icon URLs. nodejs-mobile runs all of them today.

**Rejected.**

- **Bare** (Holepunch's runtime). The strongest alternative: hypercore's
  addons already target it. But it has no `better-sqlite3` equivalent with
  the same synchronous API, so drizzle would first need an async SQLite
  driver; Fastify on Bare is unproven; the React Native integration is
  pre-1.0; and the maintainer pool is very small.
- **A second Hermes engine with Node-API support.** Needs shims for most of
  Node's core modules, and Node-API on Hermes depends on an unmerged fork
  that Meta has said it will not maintain.
- **QuickJS, LLRT and similar small engines.** No Node APIs or addon
  support, so hypercore, crypto and SQLite would all need rewriting.
- **Rewriting the backend in Rust.** No production-quality Rust hypercore
  exists.

**What would have to change first.** Any move needs an async SQLite driver
under drizzle and Fastify removed from core
([comapeo-core#1099](https://github.com/digidem/comapeo-core/issues/1099),
[#1100](https://github.com/digidem/comapeo-core/issues/1100)). Revisit if
maintaining the fork becomes a burden or Bare's adoption widens.

## The digidem fork, Node 24, "lite" flavour

**Decision.** Use the `digidem/nodejs-mobile` fork at Node 24, lite flavour.
The pinned release is the default `VERSION` in
`scripts/download-nodejs-mobile.sh`. August 2026.

**Why.** Upstream nodejs-mobile was on Node 18, which is past end of life
and gets no security fixes. The fork carries the mobile patch series on top
of an upstream Node release; tags are `v<node-version>-<mobile-revision>`,
and the revision is visible at runtime as `process.versions.mobile`.

The lite flavour drops ICU (`Intl`), the inspector, `node:sqlite` and
TypeScript type-stripping, and on iOS V8's compiled tiers, which are unused
there because iOS does not allow V8's just-in-time compiler. We lose nothing: the Node 18
build already had no `Intl`, we use `better-sqlite3`, and we ship plain JS.
It saves about 16 MB per Android ABI and 27 MB on the iOS device slice.
Addon prebuilds work with either flavour.

**Rejected.** Staying on Node 18 (unpatched). The full flavour (larger, for
features we do not use). Further size reductions, such as link-time
optimisation and dropping WebAssembly or HTTP/2, were not pursued.

## IPC uses Unix domain sockets

**Decision.** The native side and the node backend talk over Unix domain
sockets (on a device, socket files in the app's private storage) carrying
length-prefixed JSON. April 2026.

**Why.** Every candidate runtime can speak to a Unix socket: Node through
`node:net`, Bare through `bare-pipe`, Hermes through a small native module.
The transport therefore does not tie the module to nodejs-mobile. It also
works the same on both platforms and across the Android process boundary
between the app and the `:ComapeoCore` service.

**Rejected.** Runtime-specific channels, such as Bare's in-process pipe:
faster, with no socket system calls, but tied to one runtime.

Two open issues propose changes here: an unnamed socket pair on iOS (#242)
and reading the keys through a native addon instead of the socket (#243).

## On Android the backend runs in its own process

**Decision.** `ComapeoCoreService`, the foreground service that runs Node, is
declared with `android:process=":ComapeoCore"`, so it runs in a separate OS
process from React Native. In place since the first version, January 2025.

**Why.** Sync has to continue when the activity is gone, which on Android
takes a foreground service (a service with a permanent notification, which
Android keeps running in the background). In its own process the backend
survives a React Native reload or the main process dying, and Android can
reclaim either process without the other when memory is short: Node's heap,
SQLite and the crypto buffers stay out of the React Native process.

**Rejected.** Running the service in the main app process: any death of that
process would stop sync and its notification. The cost of the separate
process is that the two can only talk through the operating system, which
the sockets do.

## Two sockets: RPC and control

**Decision.** `comapeo.sock` carries `@comapeo/ipc` RPC; `control.sock`
carries lifecycle frames and the key handshake. April 2026.

**Why.** The control socket must be bound first, so native can send the
root key before `MapeoManager` exists; the RPC socket is bound after. The
control socket accepts several clients and replays `started`, `ready` and
the last terminal frame to late joiners, which only makes sense for
lifecycle state. And RPC clients get a clean request/response stream with
no lifecycle frames to filter out.

**Rejected.** One socket with lifecycle frames mixed into the RPC stream.
Tried in a prototype: it forced every RPC client to filter frames, and the
replay rules did not fit an RPC channel.

## Lifecycle state reaches the Android app process over a second socket connection

**Decision.** On Android the React Native module opens its own read-only
connection to `control.sock` to follow the service's state. April 2026.

**Why.** The state machine lives in the `:ComapeoCore` process. Reusing the
existing socket client costs a few dozen lines, the backend's replay gives
late joiners the current state, and Node remains the single source of
lifecycle state on both platforms.

**Rejected.** Android's own ways of passing messages between components:
intent broadcasts (no replay for late joiners), `LocalBroadcastManager`
(does not cross processes), a bound service or AIDL (moves state into Kotlin
and duplicates Node's state machine), and `FileObserver` (unreliable under
load). A `ContentProvider` with an observer was the runner-up: late joining
comes free, but it needs more new code.

## Keys are sent over the control socket, not in arguments

**Decision.** The root key and master key reach the backend in an `init`
frame after the backend reports `started`, not in its arguments or
environment. April 2026.

**Why.** Arguments become `process.argv`: immutable strings that every
module in the backend can read for the life of the process and that are
easy to log by accident. Environment variables are the same and are also
inherited by any child process. A frame is consumed once, native zeroes its
copy, and there is one place for the scrubbers to cover. The cost is one
round trip and a rule that the control socket is bound first. Socket paths
and Sentry settings, which are not secret, are still passed as arguments.
iOS runs Node in the app process and does not strictly need the handshake,
but one boot path for both platforms is simpler than two.

**Rejected.** Passing the root key as an argument, tried in a prototype.

## The backend's Sentry client is built from `@sentry/core`

**Decision.** The backend does not depend on `@sentry/node` or
`@sentry/node-core`. `backend/lib/sentry-init.js` assembles a small client
from `@sentry/core`, as `@sentry/deno` and `@sentry/vercel-edge` do. August
2026.

**Why.** `@sentry/node-core` brings `@sentry/opentelemetry` and the
OpenTelemetry SDK with it. In the bundle that was a 442 KB chunk, parsed and
run on every boot that has a DSN, which is every production boot, at the
moment Android is most likely to kill the foreground service for memory. The
backend used almost none of it: it registers no auto-instrumentation, sends
through its own transport, handles fatal errors itself, and leaves device
context to the native SDKs. `@sentry/core` has its own tracing, with every
function the backend calls.

Measured on a Pixel 7a (API 34) emulator with release builds, medians:

| | `@sentry/node-core` | `@sentry/core` only |
|---|---:|---:|
| Sentry chunk, minified | 442 KB | 85 KB |
| All backend JS | 3,332 KB | 2,955 KB |
| SDK load and init (`boot.loader-import-sentry-node`) | 1,118 ms | 200 ms |
| Service process memory (PSS) after `ready` | 107 MB | 103 MB |
| Service process peak memory (RSS) | 245 MB | 238 MB |
| Service CPU time at `ready` | 6.12 s | 5.86 s |

In production the same SDK load and init span ran at p50 101 ms and p95 567 ms
over 30 days before the change.

Memory is the firm result. Boot time improves by only about 4%: the import of
`index.mjs` that follows takes 0.6 to 0.9 s longer, probably because V8 now
grows its heap there instead of during SDK load. That cause is not confirmed.

**Given up.** Breadcrumbs for outbound HTTP requests, source-context lines
and local variables on stack frames, and the OpenTelemetry tracer provider,
so OpenTelemetry spans from a dependency can no longer be collected without
extra code. The full list is in
[SENTRY.md](./SENTRY.md#the-backends-sdk).

**Rejected.**

- **Named imports from `@sentry/node-core`**, so the bundler can drop unused
  exports. The chunk shrank by 95 KB but load time and memory did not change:
  the cost is the code that runs at import and init, which stays.
- **`@sentry/node-core` without OpenTelemetry.** Not possible: its scope and
  context handling is the OpenTelemetry context manager.
- **Waiting for Sentry.** No lighter Node SDK was announced for v10.

**What would change this.** Sentry SDK v11's `@sentry/node` no longer sets up
OpenTelemetry by default, and `@opentelemetry/api` is its only OpenTelemetry
dependency. Re-measure against it when upgrading.
