# @comapeo/core-react-native

Runs [CoMapeo Core](https://github.com/digidem/comapeo-core) inside a React
Native app. The core runs in an embedded Node.js runtime: in a separate
background process on Android, and on a thread inside the app process on iOS.
This package gives you an RPC client for the core, a lifecycle observer,
notification helpers for Android, an offline map server, and an Expo config
plugin that applies the native setup.

The package contains native code, so it does not work in Expo Go. Use a
development build.

## Requirements

- Expo SDK 56. Building for iOS therefore needs Xcode 26.4 or later.
- Android 7.0 (API 24) or later; iOS 16.4 or later.
- A Kotlin `MainApplication` on Android. The config plugin refuses to run on a
  Java one (see [Config plugin](#config-plugin)).
- `@sentry/react-native` 8.x (8.13 or later), as a peer dependency. It must be
  installed even if you do not use Sentry; it does nothing until you configure
  it (see [Sentry](#sentry)).

`@comapeo/ipc` lists `@comapeo/core` as a peer dependency, so npm installs it
in your app. Your app uses it only for types: the copy that runs is bundled
inside this package.

## Installation

### Expo project

```sh
npx expo install @comapeo/core-react-native @sentry/react-native
```

Add the config plugin to `app.json` or `app.config.js`:

```json
{
  "expo": {
    "plugins": ["@comapeo/core-react-native"]
  }
}
```

Then build:

```sh
npx expo prebuild
npx expo run:android   # or: npx expo run:ios
```

The plugin runs during `prebuild`. Its options are described under
[Config plugin](#config-plugin).

### Bare React Native project

Install and configure [Expo modules](https://docs.expo.dev/bare/installing-expo-modules/)
first, then:

```sh
npm install @comapeo/core-react-native @sentry/react-native
npx pod-install
```

The config plugin only runs under `expo prebuild`. Without prebuild you must
make its changes by hand. `app.plugin.js` is short and is the reference for
exact file contents and key names.

Android:

- In `MainApplication.onCreate`, straight after `super.onCreate()`, return
  early in the backend process so React Native is not initialised there:

  ```kotlin
  if (com.comapeo.core.ComapeoProcessGuard.isBackendProcess(this)) {
    return
  }
  ```

  From Java the call is `ComapeoProcessGuard.INSTANCE.isBackendProcess(this)`.
  Without this guard the background process runs full React Native start-up
  before it can promote itself to a foreground service, and on a slow device
  Android kills it for missing its start deadline.
- Add a network security config that permits cleartext HTTP to `127.0.0.1` and
  `localhost` only, and point `android:networkSecurityConfig` on
  `<application>` at it. The map server and blob server run as plain HTTP on
  loopback, which release builds otherwise block.

iOS:

- In `Info.plist`, set `NSAppTransportSecurity` → `NSAllowsLocalNetworking`
  to `true` (lets the app reach the loopback servers without opening plain HTTP
  to the internet).
- In `Info.plist`, set `NSLocalNetworkUsageDescription`. iOS blocks the
  backend's connections to other devices on the local network without it, and
  does so silently.
- In the `post_install` block of your Podfile, set
  `BUILD_LIBRARY_FOR_DISTRIBUTION = YES` for every pod target whose name starts
  with `Sentry`. The module's Swift code calls Sentry APIs that Xcode 26 drops
  otherwise.

If you use Sentry, a default config or a custom online map style, also write
the manifest meta-data, `Info.plist` keys and bundled file that the plugin
would write for those options.

On Android you may also hit a manifest-merger conflict over backup rules; see
[Android backup rules](#android-backup-rules).

## Using the API

The module starts the backend by itself: on Android when an activity (a
screen) of your app resumes, on iOS when the app first becomes active. There
is no JS call to start, stop or restart it. You talk to it through `comapeo`
and watch it through `state`.

```ts
import {
  comapeo,
  comapeoServicesClient,
  state,
  getNotificationPermissionsAsync,
  requestNotificationPermissionsAsync,
  setServiceNotification,
} from "@comapeo/core-react-native";
```

These six names are the whole public API of the main entry point
(`src/index.ts`), plus the types in `src/ComapeoCore.types.ts`. Sentry has its
own entry point, `@comapeo/core-react-native/sentry`.

### `comapeo`: the CoMapeo Core client

`comapeo` is a client for CoMapeo Core's `MapeoManager` API (projects,
observations, invites, sync), created with
[`@comapeo/ipc`](https://github.com/digidem/comapeo-ipc). See CoMapeo Core's
documentation for the methods.

```ts
const projectId = await comapeo.createProject({ name: "My project" });
const project = await comapeo.getProject(projectId);
```

You do not need to wait for `STARTED` before calling it. Messages sent before
the backend is ready are held and delivered once it connects.

Every call times out after 30 seconds, counted from when you make the call. A
call that gets no answer in that time rejects with `RPC_TIMEOUT`. This includes
calls made while the backend is in `ERROR` or not running, and also long
operations that wait on other devices, such as accepting an invite or leaving a
project while a slow device is still syncing. For those, the work may still
finish in the backend after your call has rejected.

The one exception is `project.$member.invite()`, which resolves only when the
invitee responds and so has no timeout. If the backend dies while an invite is
pending, that call never settles.

### `comapeoServicesClient`: app services

A second client for services the backend provides to the app. Today it has one
member, the map server (see [Map server](#map-server)):

```ts
const baseUrl = await comapeoServicesClient.mapServer.getBaseUrl();
// "http://127.0.0.1:<port>"
```

### `state`: lifecycle

```ts
state.getState(); // "STOPPED" | "STARTING" | "STARTED" | "STOPPING" | "ERROR"

const sub = state.addListener("stateChange", (next, error) => {
  if (next === "ERROR") {
    // error is { errorPhase, errorMessage }, or null if the detail is missing
  }
});
sub.remove(); // when done
```

`STARTED` means the backend has built `MapeoManager` and RPC calls will be
answered. `STARTING` covers everything before that. On first launch this
includes deriving keys from the root key, which can take several seconds on a
low-end device.

On `ERROR`, `errorPhase` is a short tag for where it failed (a backend boot
step such as `init`, or a native one such as `rootkey`) and `errorMessage` is
for developer logs, not for showing to users. The full list of phases is in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#errors).

`state.getLastError()` returns the same detail, but the native side clears it
once the state moves on, so keep what the event gave you if you need it later.

`state.addListener("messageerror", (err) => …)` fires when the native side
receives a control message it cannot parse. It does not change the state and
is useful only for debugging.

### Recovering from `ERROR`

There is no JS API to restart the backend, and the module does not relaunch
the app or prompt the user for you. What a host app can do is:

1. Record the error. If you use [`initSentry`](#sentry), the module already
   reports every `ERROR` to Sentry; otherwise log `errorPhase` and
   `errorMessage` yourself.
2. Ask the user to close and reopen the app, with a message in your own words.
   Relaunching the app starts a new backend.
3. If the same error comes back on every launch (a root key that cannot be
   read, for example), relaunching will not fix it. Count failures across
   launches and, after a few, show a screen that tells the user to contact
   support, rather than asking them to relaunch again.
4. Treat `errorPhase === "rootkey-missing"` as permanent from the first
   time you see it: relaunching never fixes it. The module's data is on the
   device but its root key is not, so the existing projects cannot be
   opened or synced. Clearing the app's data (on iOS, deleting and
   reinstalling the app) starts again as a new device, but it destroys
   everything on the device that has not synced to another one, so send the
   user to support before offering it.
   [`docs/KEY-STORAGE.md`](docs/KEY-STORAGE.md#when-the-root-key-is-missing)
   says what can still be read without the key.

How it plays out differs by platform:

- **Android.** A fatal error ends the background process that runs the
  backend, and Android restarts it within a few seconds. The module's `state`
  does not reflect this: it usually moves on from `ERROR` to `STOPPED`, clearing
  the error, and stays there, and your existing client is not set up again (any
  event subscriptions it held went with the old backend). To recover, reload
  your JavaScript, for example with `Updates.reloadAsync()`; the user does not
  have to close the app.
- **iOS.** The backend runs inside the app process, and Node.js can start only
  once per process. After a fatal error the backend calls `process.exit()`,
  which ends the app process, so your listener may not run before the app
  closes. The backend comes back when the user opens the app again.

A JavaScript-only reload (`Updates.reloadAsync()` from `expo-updates`, or a
development reload) does not start a stopped backend on either platform. On
Android it reconnects to the service if one is running; on iOS the backend
thread carries on as before.

For how the service and its process are torn down, see
["Android service lifecycle"](docs/ARCHITECTURE.md#android-service-lifecycle)
in `docs/ARCHITECTURE.md`.

## Android foreground service

On Android the backend runs in a separate process, `:ComapeoCore`, as a
foreground service: a background service that Android keeps running while it
shows an ongoing notification. This is what lets sync carry on when the app is
in the background.

The module's own manifest declares the service and its permissions, and they
merge into your app automatically. The service type is `connectedDevice`,
which Android intends for exchanging data with nearby devices, including over
a local network. Your app needs to do three things:

1. **Google Play declaration.** Apps published on Google Play must complete
   the foreground service declaration for the `connectedDevice` type in the
   Play Console.
2. **Notification permission.** Ask for it at a time that suits your app (see
   below).
3. **Notification wording.** Set it in the user's language (see below).

On Android 14 and later a `connectedDevice` service also needs one of a set of
prerequisite permissions. The module declares `CHANGE_WIFI_MULTICAST_STATE`,
which is granted at install, so nothing is needed from you or the user.

### Notification permission

On Android 13 (API 33) and later, showing a notification needs the runtime
`POST_NOTIFICATIONS` permission. The module declares it and gives you helpers
to check and request it, so you do not need `expo-notifications` just for this:

```ts
const current = await getNotificationPermissionsAsync();
if (!current.granted && current.canAskAgain) {
  const result = await requestNotificationPermissionsAsync();
  if (!result.granted && !result.canAskAgain) {
    // The user chose "Don't ask again": explain why and link to app settings.
  }
}
```

Both resolve an Expo-style `PermissionResponse`
(`{ status, granted, canAskAgain, expires }`), the same shape as
`expo-camera` or `expo-location`. On Android 12 and earlier, and on iOS, they
resolve as granted without showing anything, so you can call them on every
platform.

The module never asks on its own: when to ask, the explanation, and the link to
settings are yours. The service starts whether or not the permission is
granted. Without it, Android does not show the notification in the
notification drawer; the app still appears in the system's list of running
apps. If your app already requests `POST_NOTIFICATIONS` through another
library, you do not need these helpers.

### Notification wording

The notification tells the user that the app is still running in the
background so sync can continue. Set its title and body from JS, in the user's
in-app language:

```ts
await setServiceNotification({
  title: t("backgroundSync.title"),
  body: t("backgroundSync.body"),
});
```

Call it at start-up and whenever the user changes the app's language. The
module saves the last value, so the notification shows it on the next cold
start before your JS runs. An omitted or blank field falls back to the
module's default ("Running in the background" / "Sync with connected devices
continues in the background"), which ships in English, Spanish and Portuguese
and follows the phone's language. On iOS the call does nothing.

The notification is silent and low-priority, has no actions, never adds a badge
to the app icon, and opens the app when tapped. Its channel's name and
description appear in the system settings, which Android shows in the phone's
language, so the module sets those itself from the same three translations.

### What the user can do

On Android 13 and later the user can stop the app from the system's list of
running apps. This ends both processes without any callback to the app. The
backend starts again the next time the user opens the app.

## Map server

The backend runs [`@comapeo/map-server`](https://www.npmjs.com/package/@comapeo/map-server)
over HTTP on loopback. Point a renderer such as [MapLibre](https://maplibre.org/)
at it to draw background maps, offline included:

```ts
const baseUrl = await comapeoServicesClient.mapServer.getBaseUrl();
const styleUrl = `${baseUrl}/maps/default/style.json`;
```

It serves three maps under `/maps/<id>/`:

- `custom`: an offline map (`.smp` file) the app has uploaded to the server.
  Not found until one is uploaded.
- `fallback`: a small offline map bundled with the module. Always available.
- `default`: redirects to the custom map if there is one, otherwise to the
  online style set by [`defaultOnlineStyleUrl`](#defaultonlinestyleurl) if it
  can be reached, otherwise to the fallback map.

See the map server's README for uploading and removing the custom map.

## Config plugin

Pass options as the second element of the plugin entry:

```js
// app.config.js
export default {
  expo: {
    plugins: [
      [
        "@comapeo/core-react-native",
        {
          defaultConfig: "./assets/categories.comapeocat",
          defaultOnlineStyleUrl: "https://example.com/style.json",
        },
      ],
    ],
  },
};
```

Options are written into the native projects at `prebuild`, so a change needs a
new prebuild and build. Whatever the options, the plugin always:

- adds the `MainApplication` guard that keeps React Native out of the backend
  process, and fails prebuild if `MainApplication` is not Kotlin or has no
  `super.onCreate()` call to anchor it to;
- sets `android:networkSecurityConfig` to a config that allows cleartext HTTP
  to `127.0.0.1` and `localhost` only, and sets `NSAllowsLocalNetworking` on
  iOS;
- sets `NSLocalNetworkUsageDescription` on iOS (see
  [`localNetworkPermission`](#localnetworkpermission));
- adds the Sentry hook to the iOS Podfile's `post_install` block.

The plugin owns `android:networkSecurityConfig`. When a network security config
is present, Android ignores `android:usesCleartextTraffic`, so cleartext HTTP to
any host other than loopback is blocked. If another plugin in your app also
sets a network security config, one will overwrite the other, depending on
plugin order.

### `defaultConfig`

Path to a `.comapeocat` file, absolute or relative to your project root. It is
bundled into the app and applied to every new project created without an
explicit config. Without it, new projects start with no categories. The module
does not ship one; [`@comapeo/default-categories`](https://www.npmjs.com/package/@comapeo/default-categories)
is one source. Prebuild fails if the file does not exist.

If you later remove `defaultConfig`, run `npx expo prebuild --clean`. A normal
prebuild leaves a reference to the missing file in the iOS project and the
build fails.

### `defaultOnlineStyleUrl`

The online map style the `default` map falls back to when there is no custom
map. Must be an `http` or `https` URL; prebuild fails otherwise. Defaults to
MapLibre's demo style (`https://demotiles.maplibre.org/style.json`).

### `localNetworkPermission`

The text of the iOS Local Network prompt, shown when the app first connects to
other devices on the local network to sync. Defaults to a generic English
sentence. Set it here to reword or translate it:

```js
["@comapeo/core-react-native", {
  localNetworkPermission: "MyApp connects to nearby devices to sync your data.",
}];
```

The plugin always writes `NSLocalNetworkUsageDescription`, so a value you set
in `Info.plist` some other way is overwritten. The module does not use
Bonjour (mDNS) discovery; if your app does, add its `NSBonjourServices` entries
yourself. Android needs no equivalent.

### `sentry` options

Turns on Sentry. Values are written into Android manifest meta-data and iOS
`Info.plist` keys at prebuild. `dsn` and `environment` are required; the rest
are optional. `normalizeSentryProps` in `app.plugin.js` is the authoritative
list.

| Key | Meaning |
| --- | --- |
| `release` | Release name. Defaults to `versionName+versionCode` on Android and `CFBundleShortVersionString+CFBundleVersion` on iOS. |
| `sampleRate` | Share of error events to send (0–1). |
| `tracesSampleRate` | Share of traces to send (0–1) while debug mode is off. Debug mode always sends all of them. Can stay 0: the always-on metrics carry the day-to-day performance data. |
| `rpcArgsBytes` | In debug mode, how many bytes of each RPC call's arguments the backend records on its trace spans. Default 0 (none). |
| `diagnosticsEnabledDefault` | Initial value of the diagnostics setting on a fresh install. |
| `applicationUsageDataDefault` | Initial value of the usage-data setting on a fresh install. Keep off in production. |
| `debugDefault` | Initial value of debug mode on a fresh install. Keep off in production. |
| `enableLogs` | Send Sentry structured logs from every layer. This option is the only switch. |

The plugin checks these options whenever Expo evaluates your config, so a
missing `dsn` makes every Expo CLI command fail, not just prebuild. If the DSN
comes from an environment variable, only pass `sentry` when it is set:

```js
sentry: process.env.SENTRY_DSN
  ? { dsn: process.env.SENTRY_DSN, environment: process.env.SENTRY_ENV }
  : undefined,
```

This needs `app.config.js`, not `app.json`. Without `sentry`, the plugin
removes the keys it wrote on an earlier prebuild and leaves other plugins'
keys alone.

## Sentry

Optional. The module reports errors, metrics and traces from all three parts
of the app (your React Native JS, the native code, and the Node.js backend)
into your Sentry project. It owns the JS `Sentry.init` call, so you set Sentry
up through this module, not directly. [`docs/SENTRY.md`](docs/SENTRY.md)
covers what is collected at each privacy level and how it works.

### Setup

1. Configure the plugin's [`sentry`](#sentry-options) option with at least `dsn` and
   `environment`.
2. Call `initSentry` once, at app entry, and do not call `Sentry.init`
   yourself:

```ts
import { initSentry } from "@comapeo/core-react-native/sentry";
import * as Sentry from "@sentry/react-native";

initSentry({
  integrations: (defaults) => [...defaults, Sentry.reactNavigationIntegration()],
  beforeSend: (event) => event, // runs after the module's scrubber
  beforeBreadcrumb: (crumb) => crumb, // likewise
  tags: { releaseChannel: "internal" },
});
```

`initSentry` reads the values the plugin wrote and applies them to every layer.
You cannot override the DSN, release, environment, sample rates,
`sendDefaultPii` (always `false`), `enableLogs` or the user ID; TypeScript
rejects them in the options. It does nothing if the user has turned
diagnostics off or no DSN was configured.

Nothing detects a separate `Sentry.init` call. If your app makes one, whichever
runs last replaces the other's client, and you lose either your options or the
module's scrubbing and fixed settings.

### The `/sentry` entry point

- `initSentry(options?)`: set up Sentry, as above.
- `sentryConfig`: read-only copy of the values the plugin wrote (empty when
  `sentry` is not configured). For inspection only.
- `getDiagnosticsEnabled()` / `setDiagnosticsEnabled(value)`: the diagnostics
  setting, on by default.
- `getApplicationUsageData()` / `setApplicationUsageData(value)`: the
  usage-data setting, off by default.
- `getDebugEnabled()` / `setDebugEnabled(value)`: debug mode, off by default.
  It turns itself off 72 hours after it was last turned on.
- `getRootUserId()`: a per-install ID the user can read out from an about or
  support screen. It is never sent to Sentry; the user ID on events is derived
  from it, so support can find a user's events from it.

All three settings take effect on the next launch, and turning any of them off
also deletes events waiting to be sent. The getters return the saved value,
which may not yet be the one in effect.

### Uploading debug files

Sentry needs source maps and debug symbols that match each build to show
readable stack traces. Errors come from three runtimes, and you upload the
files for each:

| Files | Cover | Uploaded by |
| --- | --- | --- |
| Backend source maps | The Node.js backend bundled in this package | `npx comapeo-rn-upload-sourcemaps` (below) |
| JS bundle source maps | Your app's React Native JS | Your normal `@sentry/react-native` setup |
| iOS dSYMs | Native iOS crashes, including the Node.js thread | Your normal `@sentry/react-native` setup |
| Android mapping and NDK symbols | Native Android crashes in both processes | Your normal `@sentry/react-native` setup |

For the backend, run the bundled CLI once for each version of this package you
ship:

```sh
SENTRY_AUTH_TOKEN=… npx comapeo-rn-upload-sourcemaps --org your-org --project your-project
```

The maps are matched by content hash (Sentry debug IDs), so the upload does not
depend on your app's release name, and repeating it is harmless. `--targets`
limits it to `android-main` or `ios`, `--url` points at a self-hosted Sentry,
and `SENTRY_ORG`, `SENTRY_PROJECT` and `SENTRY_URL` can replace the flags. The
CLI runs `@sentry/cli` from your project's `node_modules`, where
`@sentry/react-native` normally puts it; if it is not found there, add
`@sentry/cli` to your devDependencies. The maps are not shipped inside your
APK or IPA.

To remap a backend stack trace from a terminal instead:

```sh
adb logcat -d | npx comapeo-rn-symbolicate
```

For your own JS and native files, use Sentry's usual tooling. In an Expo app,
add the [`@sentry/react-native/expo`](https://docs.sentry.io/platforms/react-native/manual-setup/expo/)
plugin alongside this one; it sets up the uploads during the build and does not
call `Sentry.init`, so it does not conflict with `initSentry`:

```js
plugins: [
  ["@comapeo/core-react-native", { sentry: { /* … */ } }],
  ["@sentry/react-native/expo", {
    organization: process.env.SENTRY_ORG,
    project: process.env.SENTRY_PROJECT,
  }],
],
```

The build needs `SENTRY_AUTH_TOKEN`. In a bare project, follow Sentry's
[source maps](https://docs.sentry.io/platforms/react-native/sourcemaps/) and
[debug symbols](https://docs.sentry.io/platforms/react-native/upload-debug/)
guides. If you set a release name in your own Sentry tooling, use the same one
the plugin uses (its default, or the `release` option), so events from every
layer land in the same release.

## Backups and device transfer

The module keeps the root key and all of the backend's data out of cloud
backups and device-to-device transfers, on both platforms. The root key never
leaves the device, and without it the projects in the data cannot be opened.
So after a restore or a move to a new phone the module starts as a new device
with no projects, and the user gets their data back by being invited to their
projects again and syncing. The module does not change how your app's own
storage is backed up, so that may still arrive on the new phone.
[`docs/KEY-STORAGE.md`](docs/KEY-STORAGE.md#backups-restores-and-reinstalls)
lists what is excluded and what each backup route carries.

On iOS there is nothing to configure.

### Android backup rules

The module's manifest sets `android:dataExtractionRules` and
`android:fullBackupContent`, and the manifest merger applies them to your app.
Setting `android:allowBackup="false"` does not replace them: on Android 12+
some manufacturers still run device-to-device transfer for such apps.

If your app sets either attribute itself, or uses a library whose config
plugin does (`expo-secure-store`, for example), the manifest merger fails with
a "different value declared" error. To fix it, either:

- point your `<application>` at the module's files,
  `android:dataExtractionRules="@xml/comapeo_data_extraction_rules"` and
  `android:fullBackupContent="@xml/comapeo_backup_rules"`, which then pick up
  any change in a later release of the module; or
- copy every `<exclude>` from the module's files in
  [`android/src/main/res/xml/`](android/src/main/res/xml/) into your own
  rules, under `<cloud-backup>`, `<device-transfer>` and
  `<full-backup-content>`, and check them again when you upgrade the module.

In both cases add
`tools:replace="android:dataExtractionRules,android:fullBackupContent"` to
your `<application>` tag.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, tests and conventions, and
[AGENTS.md](./AGENTS.md) for a map of the code and the other docs.
