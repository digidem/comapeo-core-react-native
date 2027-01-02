# @comapeo/core-react-native

An Expo module that runs [`@comapeo/core`](https://github.com/digidem/comapeo-core) (a Node.js library) inside a React Native app. Node.js is embedded with nodejs-mobile, and React Native talks to it over Unix domain sockets. [CoMapeo](https://comapeo.app/) is Awana Digital's offline-first mapping and monitoring app; [`comapeo-mobile`](https://github.com/digidem/comapeo-mobile) is the host app that uses this module.

## Public API

`src/index.ts` exports `comapeo` (an `@comapeo/ipc` client for `MapeoManager`), `comapeoServicesClient` (a client for app services, today the map server URL), `state` (`getState()`, `getLastError()`, and the `stateChange` and `messageerror` events) and three helpers for the Android notification: `getNotificationPermissionsAsync`, `requestNotificationPermissionsAsync`, `setServiceNotification`. Sentry setup is a second entry point, `@comapeo/core-react-native/sentry` (`src/sentry.ts`), and the Expo config plugin is `app.plugin.js`.

## How it works

Node.js runs `backend/`, which builds a `MapeoManager`. Native code (Kotlin, Swift) starts Node and connects to two Unix sockets that Node opens:

- `comapeo.sock`: RPC. JS calls `comapeo.*`; native passes the JSON through. Calls made before the backend is ready are queued, with a 30 s timeout per call.
- `control.sock`: start-up, shutdown and backend telemetry. Node sends `started`, then `ready` or `error`; native sends the root key (`init`) and `shutdown`. JS sees the result as `state`.

Where Node runs:

- **Android:** in its own process, `:ComapeoCore`, inside a foreground service (a service with a permanent notification, which Android keeps running in the background). The main app process is a second, listen-only client of `control.sock`.
- **iOS:** on a thread in the app process. It starts the first time the app is in the foreground and runs until the app is terminated.

Node can start only once per OS process, so a new backend always means a new process. Full description and a file-by-file code map: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Directory layout

```
├── src/            # React Native side: public API, Sentry entry point, CLIs
├── backend/        # Node.js backend, its own npm project; bundled by scripts/build-backend.ts
├── android/        # Kotlin module, the :ComapeoCore service, JNI bridge (C++ that starts Node)
├── ios/            # Swift module and service, Node bridge, Swift package tests (ios/Tests/)
├── app.plugin.js   # Expo config plugin
├── scripts/        # Build tooling and the local Android test runner
├── test-support/   # Test cases shared by the src/ and backend/ suites
├── apps/
│   ├── integration/  # Hosts the compiled native tests (iOS XCTest, Android androidTest); also a dev app
│   └── e2e/          # End-to-end app: an in-app JS test suite driven by Maestro
├── maestro/        # Maestro flows for the e2e app
└── docs/           # See "Documentation" below
```

## Commands

Use Node 24. [`CONTRIBUTING.md`](./CONTRIBUTING.md) lists every script and how to run each test layer.

```bash
npm install            # install root deps and compile the TypeScript
npm run setup          # fetch nodejs-mobile, build the backend, install the test apps
npm run lint           # ESLint
npm test               # Jest unit tests (src/)
npm run backend:test   # backend unit tests (node --test)
npm run test:swift     # Swift package tests on macOS
npm run test:android   # Android tests on a device or emulator
```

## Things that catch people out

- `npm install` does not build the backend. Run `npm run setup` (or `npm run backend:build`) before any native build.
- There are two npm projects, the root and `backend/`, each with its own lockfile. Dependency work usually touches both. The two apps under `apps/` have their own as well.
- Generated, do not edit: `android/src/main/assets/`, `android/src/main/jniLibs/`, `ios/Frameworks/`, `ios/nodejs-project/`, `src/version.ts`, and `apps/*/ios` and `apps/*/android` (edit `apps/integration/tests/` and the app plugins instead).
- `process.exit()` in the backend ends the whole OS process: the service process on Android, the app on iOS.
- A control-socket frame type is defined in three places: `backend/` (sender or handler), `android/.../ControlFrame.kt` and `ios/ControlFrame.swift`. Change all three together.
- On Android, `SharedPreferences` (the key-value store) is not safe for two processes writing one file: each write replaces the whole file. Give a new stored value a file with one writer process, as `ServiceNotificationContent.kt` and `BackgroundAnchors.kt` do. The Sentry preferences file (`ComapeoPrefs.kt`) is written by both processes; its comments note the races that allows.
- Android 7.0 (API 24) is the oldest supported version. Fix problems there; do not raise it.
- Call the two ends of a socket "the node backend" and "the native side". In CoMapeo a "peer" is another device.
- Keep test-only parameters out of production code, and prefer a behaviour test in the e2e suite to a unit test of internals.

## Updating `@comapeo/core`

A bump touches three places: the root, `backend/` and `apps/e2e`. A workflow opens the pull request for the first two; `apps/e2e` is done by hand. The steps are in [`CONTRIBUTING.md`](./CONTRIBUTING.md#dependency-updates).

## Bundled skills

Project procedures, in `.claude/skills/`:

- [`native-addon-loading`](.claude/skills/native-addon-loading/SKILL.md): a native Node addon fails to load at runtime.
- [`android-instrumented-tests`](.claude/skills/android-instrumented-tests/SKILL.md): running Android tests and reading logcat.
- [`maestro-mobile-e2e`](.claude/skills/maestro-mobile-e2e/SKILL.md): writing and debugging the Maestro e2e flows.

Copied unchanged from [`expo/skills`](https://github.com/expo/skills) (re-sync from upstream, do not edit by hand): [`expo-module`](.claude/skills/expo-module/SKILL.md) (the Expo Modules API, which this repo is built on), [`expo-dev-client`](.claude/skills/expo-dev-client/SKILL.md) and [`upgrading-expo`](.claude/skills/upgrading-expo/SKILL.md).

## Documentation

- [`README.md`](./README.md): for developers of the host app. Install, config plugin, JS API, recovering from `ERROR`, Sentry options, Android requirements.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md): setup, every npm script, running each test layer, commit, PR and release conventions.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): processes, sockets, boot, state, errors, the Android service, code map.
- [`docs/BUILD.md`](docs/BUILD.md): the backend build and native addon packaging and loading.
- [`docs/TESTING.md`](docs/TESTING.md): test layers, CI workflows, the merge queue, the e2e device suite.
- [`docs/SENTRY.md`](docs/SENTRY.md): telemetry.
- [`docs/BENCHMARKING.md`](docs/BENCHMARKING.md): the backend's memory figures and comparing two builds on a device (`npm run bench:android`).
- [`docs/KEY-STORAGE.md`](docs/KEY-STORAGE.md): root key storage and the master-key cache.
- [`docs/DECISIONS.md`](docs/DECISIONS.md): decision records, starting with the choice of runtime.
