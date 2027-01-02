# Telemetry (Sentry)

This module reports errors, metrics and a small set of traces to Sentry from
the three runtimes it owns: the React Native (RN) JS layer, the native layer
(Kotlin, Swift) and the embedded Node.js backend. This document explains how
that works, what is collected at each privacy tier, and how to check a
release. The steps a host app follows to turn Sentry on are in the README's
"Sentry" section.

## What to know first

- `@sentry/react-native` is a required peer dependency, so the Sentry SDKs are
  always in the app. Nothing is sent unless the host passes a `sentry` block
  with a DSN (the address of a Sentry project) to the config plugin. Without
  one, every layer stays inert.
- Three user toggles decide what is sent: `diagnosticsEnabled` (on by
  default), `applicationUsageData` (off) and `debug` (off, and expires 72
  hours after it is turned on). Each process reads them at start, so a change
  applies from the next launch.
- Configuration is baked into the app at `expo prebuild`, read by native code
  at process start, and passed to the backend as command-line arguments. No JS
  runs on that path, so the backend is instrumented even when Android starts
  the foreground service before React Native is up.
- The backend never talks to Sentry over the network. Its SDK hands every
  envelope (Sentry's unit of upload) to native code over the control socket,
  and the native SDK uploads it with its offline queue.
- Day-to-day performance comes from metrics, which are aggregate. The only
  trace sent by default is the boot trace; per-RPC traces need `debug`.
- Scrubbers redact keys, coordinates and URL paths as a safety net. The real
  rule is that call sites never capture such data.

## Processes, SDKs and the `proc` / `layer` tags

Every event carries two tags that say where it came from. `proc` is the
operating-system process: `main` for the app process, `fgs` for Android's
`:ComapeoCore` process, which runs the foreground service (a service Android
keeps alive in the background because it shows a permanent notification) and
the embedded Node backend. `layer` is the runtime: `rn`, `native` or `node`.

Each runtime has its own SDK instance, sharing the DSN, environment and
release:

| Where | SDK | Started by | `proc` / `layer` |
|---|---|---|---|
| RN JS, both platforms | `@sentry/react-native` | host calls `initSentry()` (`src/sentry.ts`) | `main` / `rn` |
| Android app process, native | sentry-android | the RN SDK's native init, triggered by `initSentry()` | `main` / `native` |
| Android `:ComapeoCore` | sentry-android | `SentryFgsBridge.init` from `ComapeoCoreService.onCreate` | `fgs` / `native` |
| iOS, native | sentry-cocoa | `SentryNativeBridge.initFromConfig` from `AppLifecycleDelegate` `didFinishLaunching` | `main` / `native` |
| Node backend | `@sentry/node-core` | `backend/loader.mjs`, only when `--sentryDsn` is passed | `fgs` / `node` |

Android creates a fresh `Application` object in each process, so the host's
SDK never reaches `:ComapeoCore` and the bridge starts a second sentry-android
there. The library manifest sets `io.sentry.auto-init=false` so these are the
only two places sentry-android starts.

On iOS the module starts sentry-cocoa in `didFinishLaunching`, before
`applicationDidBecomeActive` starts Node, so the boot trace has a live SDK.
`initSentry()` therefore passes `autoInitializeNativeSdk: false` on iOS only;
a second native init would replace the running client. On Android it keeps the
RN default, which is what starts sentry-android in the app process.

Consequences of the split:

- `SentryFgsBridge` methods do nothing until `init` has run in that process
  and swallow their own exceptions. The bridge is never initialised in the
  Android app process, so the Kotlin `log()` helpers there write to logcat
  only. The one native emitter in that process is the exit-reason collector,
  which calls the SDK directly, after adding the module's metric scrub to it
  (see "Scrubbers").
- The backend sets `proc: fgs` in its initial scope on both platforms
  (`backend/lib/sentry.js`), so on iOS its events say `fgs` although Node runs
  in the app process.
- The RN layer and the Android foreground service tag events with
  `comapeo.rn` (the module's version label; a bare semver means a published
  npm release), `comapeo.rn.sha` (source commit) and a `comapeoBackend`
  context listing the bundled backend dependencies. The plugin writes these
  into manifest meta-data for the foreground service. The iOS native init does
  not set them. The backend adds a `nodejs_mobile` tag.

Tag keys and breadcrumb categories are defined in `SentryTags.kt`,
`SentryTags.swift` and `src/sentry-tags.ts`. Some call sites use string
literals, so search for the value as well as the constant.

## How configuration reaches each layer

The config plugin (`app.plugin.js`) is the source of truth. At prebuild it
writes the `sentry` options into `<application>` meta-data in
`AndroidManifest.xml`, which both Android processes can read, and into
`Info.plist` keys prefixed `ComapeoCore`, so they don't collide with
`@sentry/react-native`'s own keys. The key names are `ANDROID_KEYS` and
`IOS_KEYS` in that file; `SentryConfig.kt` and `SentryConfig.swift` repeat
them and must be kept in step by hand.

- `dsn` and `environment` are required in a `sentry` block; the plugin throws
  at prebuild otherwise. Without a `sentry` block it removes every key it
  owns, so a `--no-clean` prebuild cannot ship a stale DSN.
- The native readers return `null` when the DSN is missing, which every layer
  treats as "Sentry off". Android also returns `null`, with a log line, if the
  DSN is set but `environment` is not.
- An omitted `release` becomes `versionName+versionCode` on Android and
  `CFBundleShortVersionString+CFBundleVersion` on iOS. EAS increments the
  build number, so each build gets its own release.
- The `*Default` options seed the toggles on a fresh install. Omitted, they
  mean diagnostics on, usage data off and debug off (`ComapeoPrefs.{kt,swift}`).
  Once the user sets a toggle, the stored value wins.

From there the config goes three ways:

1. **Native SDK init**, as above. The foreground service and iOS skip it when
   `diagnosticsEnabled` is off.
2. **Backend argv.** `buildBackendArgs` in `NodeJSService.kt` and
   `buildSentryArgs` in `NodeJSService.swift` append `--sentry*`, toggle,
   device-tag and trace flags after the positional arguments; `argSpec` in
   `backend/lib/sentry.js` parses them. With no config, or diagnostics off, no
   `--sentry*` flag is passed and the backend never loads its SDK.
3. **The `sentryConfig` export** of the `/sentry` sub-export: the RN-relevant
   subset plus the derived `userId` and device tags, or `{}` without a
   `sentry` block. It is for inspection; `initSentry()` is the only supported
   way to start Sentry.

## The three toggles

| Toggle | Adds | Default | Stored as |
|---|---|---|---|
| `diagnosticsEnabled` | Everything: SDK init in every layer, errors, the boot trace, metrics | on | `sentry.diagnosticsEnabled` |
| `applicationUsageData` | Usage-revealing detail (see "What each tier sends") and a permanent `user.id` | off | `sentry.applicationUsageData` |
| `debug` | Per-RPC traces at full rate, backend console capture, `rpc.args` | off | `sentry.debug`, `sentry.debugEnabledAtMs` |

The values live in `ComapeoPrefs` (SharedPreferences on Android, UserDefaults
on iOS). The JS getters and setters are in `src/sentry.ts`.

- **Restart to activate.** Each process builds its SDK options and the
  backend argv from a snapshot taken at start. The JS getters return the saved
  value, which can differ from what is active this session. Changing hooks on
  a live RPC server, mid-sync, would mix two configurations in one session.
- **The other two depend on diagnostics.** With diagnostics off nothing
  initialises Sentry, so usage data and debug have no effect; their stored
  values are kept.
- **Turning any toggle off** writes the value, then deletes the SDK's on-disk
  envelope cache (`<cacheDir>/sentry/` on Android, `<Caches>/io.sentry/` on
  iOS), so envelopes queued but not yet sent are dropped. The SDK in the
  current process stays initialised until the process ends.
- **Turning diagnostics or usage data back on** resets the exit-telemetry
  anchors (see "App-exit telemetry").
- **`debug` expires** 72 hours after it was last turned on. The check runs at
  process start; an enable time in the future also counts as expired. The
  Android foreground service and iOS then add a `comapeo.debug.auto_disabled`
  breadcrumb.
- **Trace sampling.** The RN SDK and the backend use a rate of 1.0 while
  `debug` is on, otherwise the plugin's `tracesSampleRate` (0 if unset, the
  expected production setting). Native computes the backend's rate and passes
  it in. The native SDKs use the plugin rate only; the boot transaction is
  force-sampled. The backend samples the sync-session transaction at 100%
  whenever usage data is on.

## What each tier sends

The diagnostic tier carries aggregate, low-cardinality operational signal.
Usage data adds the dimensions that would show what a particular user does or
how much they hold. `debug` is for a bounded investigation.

| Signal | Tier |
|---|---|
| Errors and warnings from every layer, with breadcrumbs | diagnostic |
| The boot trace, always sampled | diagnostic |
| Metrics: RPC latency by status and device class, boot and shutdown phases, boot outcome, sync duration, backend heap and event-loop delay, storage-size bucket, transport errors, key storage, app exits | diagnostic |
| `user.id` as a hash that changes every UTC month | diagnostic |
| `method`, `backend_state` and `backend_state_changed` on an RPC call that timed out (see "RPC timeouts") | diagnostic |
| `method` attribute on the RPC latency metrics | usage |
| Sync peer-count and byte-volume buckets, and the sync-session transaction | usage |
| Exact `alive_for_ms` / `backgrounded_for_ms` on Android exit metrics | usage |
| `node_resources` context (free memory and disk at capture time) on backend events | usage |
| App background/foreground breadcrumbs from the RN layer | usage |
| Fuller native contexts (screen, timezone, locale, kernel, OS build, app name) on native warnings, messages and transactions; `boot.kind`; boot span data | usage |
| Permanent `user.id` | usage |
| Per-RPC traces, other RN transactions at full rate, backend `consoleIntegration` | debug |
| `rpc.args` on server spans, cut to the plugin's `rpcArgsBytes` | debug, with `rpcArgsBytes > 0` |

No toggle unlocks anything in "What is never captured".

### Context trimming on native events

`SentryScopeTier.kt` and `SentryScopeTier.swift` trim the device, OS and app
contexts the native SDKs attach. What is kept depends on the kind of event.

**Warnings, messages and transactions** are rebuilt from an allowlist, so a
field added by a future SDK is dropped rather than shipped:

| Context | Diagnostic tier | Usage tier adds |
|---|---|---|
| Device | manufacturer, brand, model, model ID, family, CPU architecture, simulator flag, processor count, memory size, storage size rounded up to a marketed size (8, 16, 32 … 1024 GB) | screen size and density, timezone, and on iOS locale |
| OS | name, version | kernel version, build |
| App | ID, version, build | name |
| `culture` (locale, timezone, calendar) | removed | kept |

On `comapeo.boot` the diagnostic tier also removes `boot.kind` and all span
data.

**Error and fatal events are not trimmed.** They keep everything the SDK put in
the three contexts, because device detail matters most after a crash. At the
diagnostic tier only `culture` is removed; at the usage tier nothing is. The
SDKs decide what that is, so the lists below are not complete; they name the
fields that matter most for privacy. An error or fatal event carries, at both
tiers:

- **Android**: `device.id`, a random ID sentry-android stores per install and
  sends unchanged until the app is uninstalled or its data cleared; and
  everything else the SDK collects, including `device.timezone`,
  `device.locale`, whether the device is rooted, whether the app was in the
  foreground, network type, the device's boot time, battery, screen size, free
  memory and storage, exact storage size, kernel version, OS build, app name
  and the app's permission list.
- **iOS**: `app.device_app_hash`, a hash sentry-cocoa makes from the device's
  vendor ID, its model and the app ID, which stays the same until every app
  from the same vendor is uninstalled; and everything else the SDK collects,
  including the name of the screen on display (`app.view_names`),
  `device.locale`, whether the device is jailbroken, battery, screen size,
  free memory, the app's start time, kernel version, OS build and app name.

`device.id` and `app.device_app_hash` link all of one install's error and
fatal events to each other, at either tier, whatever `user.id` is.

Where the trimming runs:

- **iOS**: in `beforeSend` and `beforeSendSpan`, so it covers what
  sentry-cocoa captures itself. Envelopes from JS and the backend bypass those
  hooks.
- **Android**: in the foreground-service process, in `beforeSend` and
  `beforeSendTransaction`, together with a step that sets `device.family` to
  `Android`. Those hooks run after sentry-android's own processors have filled
  the device, OS and app contexts; an event processor added at init would run
  before them and remove nothing. The app-process SDK, which
  `@sentry/react-native` starts, is not trimmed.
- **The backend** deletes `os`, `device` and `culture` from its events so the
  native SDK fills them when it captures a forwarded error event. That event
  then goes through the native trimming above.
- **The RN layer** is not trimmed: `@sentry/react-native` copies the native
  SDK's device, OS and app contexts onto each JS event.

### `user.id`

Each install has a root user ID: 12 characters from a base-32 alphabet without
I, L, O or U, formatted `XXXX-XXXX-XXXX` so it can be read off a screen. It is
generated on first read and stored in `ComapeoPrefs`, so an uninstall resets
it. The root ID is never sent. Every layer's `user.id` is derived from it
natively (`SentryUserId.{kt,swift}`, with shared test vectors) as the first 16
hex characters of `sha256("<root>|<salt>")`. With usage data off the salt is
the current UTC `YYYY-MM`, so `user.id` does not link one month's events to
the next. With usage data on it is `permanent`, so cohort analysis works.
Error and fatal events also carry an ID that never rotates (see "Context
trimming on native events"), so the monthly rotation only unlinks metrics,
and the warnings, messages and traces that the native layer and the backend
send. On Android, every event and trace from the RN layer also carries
`device.id`.

Native derives the value at launch and hands it to each SDK: the native scope,
`--sentryUserId` for the backend, and `sentryConfig.userId`, which
`initSentry()` applies with `Sentry.setUser`. `getRootUserId()` returns the
root ID for a debug or about screen; support can recompute both derivations
from it to find a user's past events.

## What is never captured

This list holds whatever the toggles say.

- The root key or the master key, in any encoding.
- Identity keypairs derived from the root key.
- Observation contents: text, attachments, attachment paths.
- Precise location. Any geographic breakdown would have to be coarsened by the
  host app, never here.
- Text the user typed into a settings screen.
- Project IDs in raw form. If one is ever needed as a tag, hash it (SHA-256,
  truncated to 16 characters) at the capture site.
- Peer device identities, and peer counts other than as buckets.
- File paths that contain the root key or project IDs.

The rule is enforced at the call sites. For example, the IPC servers
(`backend/lib/simple-rpc.js`, `backend/lib/comapeo-rpc.js`) log only a
frame's `type` or an error's name, never the payload or `JSON.parse` error
text, which quotes the input. RPC arguments are recorded only under `debug`
with `rpcArgsBytes` set.

### Scrubbers

The scrubber exists twice, kept identical by hand: `src/sentry-scrub.ts` for
RN and `backend/before-send.js` for the backend. `test-support/scrubber-cases.js`
runs one case table against both. It walks the message, exception values,
`extra`, contexts, request data, breadcrumbs, spans and structured logs, and:

- redacts the value after a `rootKey` or `masterKey` marker (`=`, `:`, JSON,
  `util.inspect` and prose forms, quoted or not);
- redacts any object field whose key is a root or master key, or `lat`,
  `lng`, `lon`, `latitude` or `longitude`, whatever the value's type;
- redacts a number that follows a coordinate marker;
- cuts HTTP URLs on breadcrumbs and `request.url` down to scheme and host.

It filters on key names, not the shape of the value. The root key exists as a
string only inside the init frame, always next to its field name; everywhere
else it is a `Buffer`, which a base64-shape rule would not match, and the
encoding is not guaranteed to stay base64. A `Buffer` or typed array printed
next to a key name by `util.inspect` or `JSON.stringify` is redacted whole, and
to the end of the string if the text was cut before its closing character.
Other binary shapes (`ArrayBuffer`, `DataView`, a `Map` entry, and the
`Buffer(3) [Uint8Array] [ 1, 2, 3 ]` form `util.inspect` prints with
`customInspect: false`) are redacted only up to the first space. IPC code
still never logs payloads.

Neither copy looks at `event.tags`, the transaction name, `event.user` or the
fingerprint. Every tag the module sets is a constant, a version, a phase name
or an RPC method name; free text a host puts in a tag is sent as it is.

Where it is wired:

- **RN**: `beforeSend`, `beforeBreadcrumb` and `beforeSendLog` in
  `initSentry()`, ahead of any host hook, and `beforeSendTransaction`, which
  runs after every event processor. Feedback has no such hook, so the
  scrubber is also an event processor on the global scope; a processor the
  host adds later runs after it. A profile, if the host turns profiling on,
  is not scrubbed; it holds stack frames, not messages.
- **Backend**: an event processor, which runs for every event type, plus
  `beforeSendLog`.
- **Native**: neither copy runs on what the native SDKs capture themselves.
  On iOS, sentry-cocoa starts with its default options, so its network
  breadcrumbs (path kept, query removed) ride natively captured events, and
  failed HTTP requests can be captured as events.

The release tripwire (`scripts/lib/sentry-tripwire-core.mjs`) has its own
patterns as an independent check. They only need to find a key or coordinate
marker, so they are simpler than the scrubbers'.

Metrics go through `isForbiddenMetric`, which drops a metric whose name or
attribute name is on a forbidden list (device model and ID, OS version,
screen, locale, timezone, project and peer IDs, keys) or whose attribute value
looks like a coordinate. The list is copied in `src/sentry-scrub.ts`,
`backend/before-send.js`, `SentryMetricScrub.kt` and `SentryMetricScrub.swift`.
The native SDKs add `device.model` and `os.version` to every metric after that
check, so each native SDK also has a metric `beforeSend` hook that removes
forbidden attributes, drops a metric with a forbidden name or value and, on
Android, sets `device.family` to `Android`. iOS sets it at init. Android's
`SentryMetricEmit` adds it, after any hook already set, whenever the module
emits a native metric, because the app-process SDK belongs to
`@sentry/react-native`. Native metrics the host emits in the app process after
the module's first (the exit metrics, at start-up) pass through it too, until
a JS reload restarts the SDK. `user.id` is still sent with every metric.

## How backend telemetry reaches the native SDKs

The backend's SDK transport is `forwardingTransport` in
`backend/lib/sentry.js`. `envelopeToFrame` (`backend/lib/sentry-frame.js`)
turns each envelope into one of two control-socket frames:

- **`sentry-event`**: an envelope holding a single error event. Native decodes
  the event JSON (`SentryEvent.Deserializer` on Android, `SentryEventDecoder`
  on iOS) and calls `captureEvent`, so the native SDK merges its device, OS,
  app, user and breadcrumb scope as for its own events.
- **`sentry-envelope`**: everything else (transactions, sessions, metrics,
  logs, multi-item envelopes), serialised and base64-encoded. Native passes the
  bytes to its hybrid-SDK entry point (`InternalSentrySdk.captureEnvelope`,
  `PrivateSentrySDKOnly`). No native scope is applied.

`envelopeToFrame` also writes each item's byte `length` into its header:
`@sentry/core` leaves it out, and sentry-android's envelope reader rejects
items without it.

On Android the foreground service's `NodeJSService.kt` consumes these frames
and the app-process client ignores them; on iOS `NodeJSService.swift` does.
Two buffers cover start-up and reconnects. Frames produced before the control
socket is listening wait in a 100-entry queue in `backend/lib/sentry.js`;
overflow drops the oldest and counts a forwarding failure. `SimpleRpcServer`
keeps the last 100 Sentry frames and replays them to every client that
connects, because on Android both processes connect in no fixed order and only
the foreground service consumes them; Sentry de-duplicates repeats by event ID.

The iOS decoder is marked `@_spi(Private)` in sentry-cocoa: hybrid SDKs may use
it, but it can change in a minor release. sentry-cocoa uses it internally for
app-hang events. `ios/ComapeoCore.podspec` pins sentry-cocoa to the version
`@sentry/react-native` uses, and `scripts/check-sentry-cocoa-pin.mjs` (run in
`prepare`) fails if they drift. Re-check the decoder on every bump; if it is
removed, the fallback is to vendor sentry-cocoa's `Sources/Swift/Protocol/Codable/`.
`PrivateSentrySDKOnly` is visible only to the CocoaPods build, so the envelope
path compiles to nothing under `swift test`.

The backend loads its SDK lazily: `loader.mjs`, the entry point on both
platforms, imports `lib/sentry-init.js` (`@sentry/node-core` and the
OpenTelemetry SDK, in their own chunk) only when `--sentryDsn` is present. No
auto-instrumentation is registered, so `import-in-the-middle` is not used.
Debug IDs and sourcemaps are covered in [BUILD.md](./BUILD.md#sourcemaps); the
upload command is in the README under
["Uploading debug files"](../README.md#uploading-debug-files).

## Traces

### The boot trace

Every launch with diagnostics on sends one boot trace, force-sampled in native
code whatever `tracesSampleRate` says.

```
comapeo.boot  (native transaction, op "boot")
├─ boot.fgs-launch       Android, boots the activity started
├─ boot.extract-assets   Android, first boot after install or update
├─ boot.node-spawn
│   └─ (backend transactions in the same trace)
│       ├─ boot.loader-init
│       │   ├─ boot.loader-import-sentry-node
│       │   └─ boot.import-index
│       ├─ boot.master-key-derive   only when no master key is cached
│       └─ boot.manager-init
└─ boot.rootkey-load     span data: generated = true on first install
```

- The native transaction opens in `NodeJSService.start()` and closes on the
  first transition out of `STARTING`: status `ok` (started), `internal_error`
  (error) or `cancelled` (stopping or stopped).
- On Android a boot the activity started is backdated to the moment it asked
  for the service. Android boot transactions carry `boot.kind`:
  `user-foreground`, `user-background` (the activity restarting a killed
  service as it pauses) or `system-restart` (Android restarted the service
  with no intent, so there is no `boot.fgs-launch`). Filter these separately.
- Every boot span uses `op = name = "boot.<phase>"`, because sentry-java child
  spans have no separate name. Filter the timeline with `op:boot.*`.
- Native passes the `boot.node-spawn` span's `sentry-trace` header to the
  backend as `--sentryTrace` (Android also passes `--sentryBaggage`), and
  `withBootTrace` in `backend/lib/sentry.js` continues the trace.
- `boot.master-key-derive` on the first boot after install is normal. Seeing
  it on every boot of one install means the master-key cache is not being
  written ([KEY-STORAGE.md](./KEY-STORAGE.md#how-the-cache-fills)).
- Linking the boot trace to the RN "App Start" transaction is open as
  [#68](https://github.com/digidem/comapeo-core-react-native/issues/68).

There is no native shutdown transaction. The backend wraps its shutdown steps
(`shutdown.close-*`) in `withSpan`, which always records the phase metric and
produces a span only when traces are sampled.

### RPC traces (`debug`)

With `debug` on, the RPC client hook in `src/ComapeoCoreModule.ts` opens an
`rpc.client` transaction per call and passes its `sentry-trace` and `baggage`
headers in the request's `metadata`; `rpcHook()` in the backend continues the
trace with an `rpc.server` transaction. The client starts a new trace unless a
suitable span is active, ignoring RN's `ui.load` and `app.start.*`
transactions, which would otherwise absorb every call made in the first
seconds. The span records `rn.send.syncMs`, the synchronous part of the send.

Neither hook ever captures an error. A rejected RPC is often expected (not
found, for example); whether to report it is the caller's decision. Both hooks
record the latency metric on every call, with or without `debug`.

### RPC timeouts

When a call gets no answer within the client timeout (see
[README](../README.md#comapeo-the-comapeo-core-client)), the client hook
records `comapeo.rpc.client.duration_ms` with `status: timeout` and three more
attributes: `method`, `backend_state` (the state JS saw when the call timed
out) and `backend_state_changed` (whether the state changed while the call was
pending). If the host app captures the `RPC_TIMEOUT` error, the `/sentry`
`beforeSend` adds the same three as the tags `comapeo.rpc.method`,
`comapeo.rpc.backend_state` and `comapeo.rpc.backend_state_changed`.

These go at the diagnostic tier, even `method`. A timeout is a rare failure
report: which call got no answer, and whether the backend was running. The
error's stack holds only timer frames, so without the tag the event would not
say which call failed. For someone who has not opted in to usage data this is
the only place a method name is sent.

### The sync-session transaction (usage data)

With usage data on, `backend/lib/sync-observer.js` opens a
`comapeo.sync.session` transaction while data sync is enabled, with
`sync.discover` and `sync.replicate` child spans. It carries only `outcome`,
`peers_bucket` and `bytes_bucket`.

## Metrics

Metrics are the day-to-day performance signal, sent with Sentry Application
Metrics from every layer. Backend metrics travel through the same forwarding
path as everything else.

Metrics come first and traces sit behind `debug` for three reasons. A metric
is aggregate (bucketed attributes, no per-user timeline, no free text), so it
can sit at the diagnostic tier where a per-operation trace could not.
Questions such as "what is the p95 latency of creating an observation on
low-end Android?" are answered directly by a distribution. And a span per call
costs battery, mobile data and Sentry ingest on every RPC, while a metric
costs almost nothing.

Each measurement is one metric carrying every dimension you would slice by:
`status`, `phase`, the device tags, and `method` at the usage tier.
Application Metrics bills by volume, not by the number of attribute
combinations, so splitting a metric into a primary and a `.by_device` copy
would double the volume and make "method by device class" impossible to
query. `method` and the sync buckets are gated for privacy, not cost.

Every metric carries `platform`, because without it a fleet figure cannot be
tied to a kind of device. Every native metric also carries `device_class` and
`os_major`: on Android all native metrics, in both processes, go through
`SentryMetricEmit.kt`, and on iOS through `SentryNativeBridge.countMetric`.
Both add the three attributes and run the metric scrub, so a call site cannot
leave them out; an attribute set at the call site wins on a name clash. In RN
and the backend only the latency metrics carry `device_class` and `os_major`:
the RPC client and server metrics, boot phases, sync duration and event-loop
delay. Count metrics, the heap gauge and shutdown phases carry `platform` only,
so a query grouped by `device_class` leaves them out.

| Family | Emitted by | Authoritative file |
|---|---|---|
| RPC latency, client and server | RN hook, backend hook | `src/sentry-metrics.ts`, `backend/lib/metrics.js` |
| Boot phases, boot outcome, master-key rejections | backend | `backend/lib/metrics.js` |
| Shutdown phases | backend | `backend/lib/metrics.js` |
| Sync duration; peer and byte buckets at the usage tier | backend | `backend/lib/metrics.js`, `backend/lib/sync-observer.js` |
| Backend heap and event-loop delay, every 60 s | backend | `backend/lib/metrics.js`, `backend/index.js` |
| Storage-size bucket, once after `ready` | backend | `backend/index.js` |
| IPC errors and forwarding failures | backend | `backend/lib/metrics.js` |
| Root and master key storage outcomes | native | `RootKeyStore.{kt,swift}`, `NodeJSService.kt` |
| App exits | native | `ExitReasonsCollector.kt`, `AppExitMetricsCollector.swift` |

When reading them:

- Backend boot-phase metrics cover the phases wrapped in `withSpan`
  (`manager-init`, `master-key-derive`). Native boot phases appear only as
  spans.
- `comapeo.sync.bytes_bucket` is always `unknown`: `@comapeo/core`'s sync
  state exposes remaining block counts, not bytes.
- The event-loop metric reports the worst stall in each 60-second window,
  because a mean hides brief long stalls. `monitorEventLoopDelay` is pure
  libuv, so it works in nodejs-mobile, and its timer stops while iOS suspends
  the app. Capturing a stall with a stack trace is not possible: Sentry's
  integrations for that need the V8 inspector, which nodejs-mobile does not
  ship, or a native addon with no build for these targets.
- The heap gauge omits `rss`, which on iOS measures the whole app.

In Sentry, open Explore → Metrics, pick the metric and group by any attribute
it carries. Traces are under Explore → Traces.

### Device tags

`DeviceTags.kt` and `DeviceTags.swift` classify the device once per process
start. Raw models would give thousands of values, each with too few samples to
act on. The raw model stays on events and traces, so one `debug` trace from a
slow class names the device.

| `device_class` | RAM | Cores |
|---|---|---|
| `low` | under 3 GB | or under 4 |
| `mid` | 3 GB or more | and 4 or more |
| `high` | 6 GB or more | and 6 or more |

The slower axis decides. RAM is the total the OS reports
(`ActivityManager.MemoryInfo.totalMem`, `ProcessInfo.physicalMemory`) in GiB,
a little below the marketed figure. `os_major` is `<platform>.<major>`, with
`.0` when the version is unknown.

## App-exit telemetry

The module records why the operating system ended its processes, to answer
"does the backend stay alive long enough on this kind of device?". Both
platforms emit a `comapeo.app.exit` count metric: a metric rather than an
event because the goal is aggregate rates, and metrics raise no issues or
regression alerts.

Exits are reported by a later process, so `os_major` on an exit metric is the
OS version at report time. An exit just before an OS update is tagged with the
new version.

### Android: `ExitReasonsCollector.kt`

- On API 30 and later, each process reads
  `ActivityManager.getHistoricalProcessExitReasons` at start and reports
  records for its own process newer than a per-process high-water mark, at
  most the newest 10 per run. Below API 30 it sets the scope tag
  `exitReasons.supported=false` instead.
- The app process runs it from `ComapeoCoreApplicationLifecycleListener`,
  after waiting up to 120 seconds for JS to start Sentry. The foreground
  service runs it from `onCreate`, so `uptime_bucket` is measured from the
  dead service's own start.
- The first run on a device stores "now" as the mark and reports nothing.
  The mark advances only after the metrics are captured and `Sentry.flush` has
  run, because metrics sit in an in-memory batch; a death in between reports
  those records again.
- Durations come from wall-clock anchors in `BackgroundAnchors.kt`: each
  process's start time and the app process's last background and foreground
  times. Each process writes only its own SharedPreferences file, because
  SharedPreferences is not safe across processes, and snapshots the previous
  session's anchors before writing its own. An exit counts as "in background"
  if the last stamp before it was a background.
- Attributes decode the reason, importance and signal, and add
  `exit.intentional`, `exit.severity`, `oem.killer.suspected` (SIGKILL while
  foreground or foreground-service: the signature of a manufacturer's own
  process killer), memory figures and coarse duration buckets. Exact
  millisecond durations are added at the usage tier. The decoded strings are a
  dashboard contract; they live in `ExitReasonTags.kt`.
- Two distributions, `comapeo.app.exit.rss_bytes` and
  `comapeo.app.exit.pss_bytes`, carry the process's memory at death in bytes,
  with the same attributes. The `rss_kb` and `pss_kb` attributes alone are
  unreadable, because Explore cannot group by a numeric attribute (the same
  reason the durations are bucketed strings). A zero from `ApplicationExitInfo`
  means the figure was not measured, which happens for some reasons and some
  manufacturers, so it is skipped rather than recorded.
- Gaps: some manufacturer killers leave no record, some ROMs clear records on
  reboot, records are written asynchronously (a quick restart may not see the
  latest, and in a burst of kills one can be skipped). Every
  foreground-service teardown ends with `Process.killProcess`, which the system
  records as `signaled`. On API 30 and above the service marks its process
  before the kill and the collector classes that record as intentional; below
  API 30 it looks like any other kill.

### iOS: `AppExitMetricsCollector.swift`

- MetricKit is Apple's framework that hands an app daily metrics collected by
  the system. sentry-cocoa subscribes only to its diagnostic payloads. The
  collector subscribes to the metric payloads, which hold `MXAppExitMetric`,
  from `didFinishLaunching`.
- MetricKit delivers daily aggregates, up to a day late. Each non-zero exit
  bucket becomes one `comapeo.app.exit` count whose value is the bucket's
  count, so nothing needs usage gating.
- `AppExitDecoder` (pure, unit-tested on macOS) sets cohort, bucket, cause
  class, severity and window. Severity drops to `warning` where another
  sentry-cocoa feature already reports the death (crashes, and foreground
  memory and watchdog kills), so kill rates don't count them twice.
- TestFlight builds receive no MetricKit data, a fresh install waits a day for
  its first payload, and windows must never be subtracted across payloads.

### Opting back in

When diagnostics or usage data goes from off to on, the setter resets the exit
anchors to now, so exits from the opted-out period are never reported. Android
resets the high-water marks and duration anchors
(`BackgroundAnchors.resetExitTelemetryAnchors`). iOS stores
`sentry.exitTelemetryResetAtMs`, and the collector drops any MetricKit window
that began before it, whole.

## Events, breadcrumbs and logs

### What is captured

- **Backend**: `handleFatal` in `backend/index.js` captures every fatal error
  (uncaught exceptions, unhandled rejections, failed boot phases, and
  `error-native` frames from Android) with `phase` and `source` tags, then
  flushes for 100 ms before exiting. A map-server start-up failure is captured
  without stopping the backend; a rejected cached master key is a warning.
- **Native**: start-up and shutdown timeouts, root-key load failures, Node
  launch failures, foreground-service start failures and self-termination
  (`NodeJSService.{kt,swift}`, `ComapeoCoreService.kt`, `RootKeyStore.kt`).
- **RN**: every `ERROR` state becomes an exception named
  `ComapeoError:<phase>`, so each phase groups as its own issue. A malformed
  control frame (`messageerror`) becomes a warning, cut to 256 characters.

One failure can produce up to three events, one per layer. An Android
root-key failure is captured by the foreground service, again by the backend
when the `error-native` frame arrives, and again by the RN layer when `ERROR`
reaches JS. Each carries different context. Native and RN events tag the phase
as `comapeo.phase`; backend events use `phase`.

Crashes in native code, including inside nodejs-mobile (a V8 abort, an addon
crash), are reported by sentry-android or sentry-cocoa as a crash of the
process Node runs in. The module does not embed `sentry-native` in Node.

### Choosing a helper

Native code has four helpers (`log.kt`, `ios/Log.swift`). `log()` writes a
logcat or `os_log` line and forwards it to Sentry structured logs; use it for
detail only a developer needs. `logCrumb()` also adds a breadcrumb; use it for
lifecycle progress (state, control frames, IPC, service lifecycle, boot
phases). `logException()` captures a throwable. `logCapture()` captures a
message for notable events with no throwable: timeouts, dropped frames,
protocol violations. Breadcrumbs are a ring buffer of about 100 per scope, so
do not add one per RPC call, or a busy sync pushes out the boot and state
history.

### Structured logs

The plugin's `enableLogs` option is the only switch. It reaches the RN SDK
through `sentryConfig`, the Android foreground service through
`SentryFgsBridge.init`, and the backend as `--sentryEnableLogs`. On iOS,
`SentryNativeBridge.initFromConfig` sets the native SDK's `enableLogs` from it
and `SentryNativeBridge.log` sends nothing while it is off. The RN layer also
writes each state change and `messageerror` as a structured log.

## Host configuration

The README's "Sentry" section has the setup steps, the plugin option table,
the options `initSentry()` accepts and locks, and the sourcemap upload
command. What a host should know beyond that:

- `initSentry()` does nothing when diagnostics is off or no DSN was baked in,
  so hosts don't need to guard the call. Its state listeners are attached when
  the sub-export is imported and stay quiet until `Sentry.init` has run.
- The host's `beforeSend` and `beforeBreadcrumb` hooks run after the module's
  scrubber and never see what it drops.
- A second call in the same JS context (a Fast Refresh that re-runs the entry
  file, for example) returns without re-initialising.
- `initSentry()` throws if the host has already called `Sentry.init`. Pass
  integrations and hooks to `initSentry()` instead. A `Sentry.init` call made
  afterwards is not detected.
- Set `environment` per build profile, for example from EAS build-profile
  environment variables read in `app.config.js`. The module never derives it.
- The DSN ends up in the APK and IPA. That is accepted: a DSN identifies a
  project and only allows sending events, which Sentry rate-limits.

## Release smoke check

Run this before every release. Unit tests cover what the Sentry code does when
it runs; this checks that events and traces reach Sentry with the right shape
from all three layers. Allow about ten minutes after triggering the flows.

### Setup

Build `apps/integration` (or `apps/e2e`) against the dedicated test Sentry
project, never production. Both apps' `app.json` already have a `sentry` block
in the plugin config; check its DSN is the test project's, then for this run:

- set `environment` to a value unique to the run, such as `smoke-2026-12-19`.
  It flows to every layer, so it marks every event from this build, and the
  tripwire searches for it;
- add `"debugDefault": true`, or RPC calls produce metrics but no spans.

Keep `tracesSampleRate: 1.0` and `applicationUsageDataDefault: true`. The
`*Default` options only seed a fresh install, so uninstall first, or set the
toggles at runtime and restart. Make a Release build
(`npm --prefix apps/integration run build:android` or `build:ios`) and run it
on a device or emulator.

### Trigger

1. Cold boot from the launcher. On Android this also starts `:ComapeoCore`.
2. In the integration app's "Sentry smoke" group, tap "Reload projects (warm
   listProjects)". Any `comapeo.*` call will do.
3. Tap "Capture RN-side exception" in the same group.

### Verify in Sentry

Filter everything by the run's `environment`.

- **Boot trace**: `comapeo.boot` with the native spans from "The boot trace",
  and the backend transactions on the same trace under `boot.node-spawn`.
  Missing backend spans mean the cross-process link is broken.
- **RPC trace**: an `rpc.client` transaction joined to an `rpc.server`
  transaction on one trace.
- **Error**: the forced RN exception appears under Issues.
- **iOS**: exactly one native SDK init, and no doubled events.
- **Tags**: `proc` and `layer` correct on each layer's events; `comapeo.rn` on
  RN and Android foreground-service events, a bare version for a build from a
  published release; `comapeo.rn.sha` carries the commit.
- **No sensitive data** in event JSON: no root or master key values, project
  IDs or coordinates. `[redacted]` means a scrubber caught something.
- **Release and environment** match the build on all three layers. The
  default release is `versionName+versionCode`.

### Scripted tripwire

`scripts/sentry-tripwire.mjs` polls the Sentry API and checks the arrival and
structure half of the list: the boot transaction and its spans, the backend
transactions on the same trace, tags, and a scan for sensitive data.

```bash
SENTRY_AUTH_TOKEN=... node scripts/sentry-tripwire.mjs \
  --org <org> --project <project> --environment smoke-2026-12-19
```

`--help` lists the options. It polls for up to `--timeout` seconds (default
60), so it can start right after the cold boot. The `sentry-tripwire` workflow
(`.github/workflows/sentry-tripwire.yml`) runs it on manual dispatch; it does
not build or launch an app.

One of its checks does not match what the native SDKs send today: it expects
the boot transaction's `op` to be `comapeo.boot` (native sends `boot`). Read
the rest of its output. Breadcrumbs, duplicate init and the event JSON stay
manual checks.

## Decisions

**The module owns `Sentry.init`.** One call site lets the module lock the DSN,
sample rates, `sendDefaultPii` and `user.id`, and put its scrubber before any
host hook. Letting hosts spread `sentryConfig` into their own `Sentry.init`
would leave privacy gating to every host.

**Configuration travels in argv, not the init frame.** Android can start the
foreground service before React Native exists, and boot errors are the ones
most worth seeing. The SDK must also be set up before `index.js` imports
anything. Argv is available before the first import and needs no JS. The DSN
is not a secret; the root key is, which is why it travels in the init frame
(see [DECISIONS.md](./DECISIONS.md#keys-are-sent-over-the-control-socket-not-in-arguments)).

**Backend telemetry goes through the native SDK.** The native SDKs already
cache offline, retry, back off and honour rate limits; the Node SDK's HTTP
transport drops envelopes when offline. Error events are decoded natively so
they get native context. Everything else stays an opaque envelope because
sentry-cocoa has no public transaction decoder, and one path on both platforms
is simpler. [#244](https://github.com/digidem/comapeo-core-react-native/issues/244)
proposes moving this traffic off the control socket.

**Metrics first, one metric per measurement, bucketed device tags.** Reasons
in "Metrics" and "Device tags". A `debug` window is bounded by the user and
the 72-hour expiry, so full sampling inside it needs no sampling logic.

**No `sentry-native` in Node, no stall-stack integration.** A crash in Node is
already a crash of the native process, which the native SDK reports. The stall
integrations need the V8 inspector or an unbuilt addon.

**`@comapeo/core` spans are not forwarded.** `@comapeo/core` emits no
OpenTelemetry spans today. Forwarding them is tracked in
[#81](https://github.com/digidem/comapeo-core-react-native/issues/81).
