# Contributing

This guide covers setting up a working copy, the npm scripts, running each test
layer on your own machine, and the pull request and release conventions.

Using the module in an app is covered in the [README](./README.md). For
orientation start with [AGENTS.md](./AGENTS.md); how the runtime works is in
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), and what CI runs and when is in
[docs/TESTING.md](./docs/TESTING.md).

## Prerequisites

- Node.js 24, pinned in [.nvmrc](./.nvmrc) (`fnm use` or `nvm use` picks it up).
- For iOS: macOS with Xcode 26.4 or later, which Expo SDK 56 requires.
- For Android: Android Studio or the Android SDK, and Java 17. Gradle downloads
  the NDK if it is missing. The module builds with the app's NDK version.
- For local end-to-end runs: [Maestro](https://docs.maestro.dev)
  (`curl -fsSL "https://get.maestro.mobile.dev" | bash`), which also needs
  Java 17 or later.

## Setup

```bash
npm install        # install the module's dependencies and build src/ (prepare)
npm run setup      # fetch nodejs-mobile, build the backend, install the test apps
```

`npm install` does not build the embedded backend, and no native build works
without it. `npm run setup` does three things:

- `download:nodejs-mobile` fetches the Node runtime for both platforms, which
  is not committed.
- `backend:build` installs `backend/`'s own dependencies (`backend:install`,
  an `npm ci`), bundles the backend and places it, with its native addons, in
  the module's `android/` and `ios/` folders.
- `npm install` in `apps/integration` and `apps/e2e`.

[docs/BUILD.md](./docs/BUILD.md) explains the first two, including how the
runtime version and flavour are chosen.

Run `npm run setup` again after pulling a change that bumps the nodejs-mobile
version or touches `backend/`. Each step also runs on its own.

There are two npm projects, the repo root and `backend/`, each with its own
lockfile. Dependency changes usually touch both.

## npm scripts

`package.json` is authoritative. The scripts for building and setup:

| Script | What it does |
|---|---|
| `setup` | First-time setup, as above |
| `build` | Compile the module's TypeScript (`expo-module build`) |
| `clean` | Remove build output |
| `download:nodejs-mobile` | Re-fetch the Node runtime and headers |
| `backend:install` | `npm ci` in `backend/` |
| `backend:build` | Install and bundle the backend for both platforms |
| `open:ios`, `open:android` | Open the integration app in Xcode or Android Studio (run a prebuild first) |

The test scripts are in the next section. The lifecycle scripts run on their
own: `prepare` (on `npm install`) writes the version file, checks the Sentry
dependency pins and builds `src/`; `prepack` rebuilds the backend so that the
published tarball contains it.

Each test app has its own scripts. `build:ios` and `build:android` make a
Release build and install it on a running simulator or emulator. They pass
`--no-install`, which skips CocoaPods (the iOS dependency manager), so if an
app's `ios/` folder is new or its pods are out of date, run `pod install` in
it first. The apps' `ios`, `android` and `start` scripts make a debug build
that loads JS from Metro, for quick work on JS:

```bash
npm --prefix apps/integration run build:android   # Release build of the integration app
npm --prefix apps/integration run ios             # debug build with Metro
```

Use a Release build when timing anything. A debug build is much slower: the
foreground service's start-up, for example, takes about ten times as long.

## Tests

Before opening a pull request, run `npm run lint`, `npm test` and
`npm run test:scripts`, which is what the `Lint & Unit Tests` check runs. If you
changed `backend/`, also run `npm run backend:test`: CI does not run it.

| Layer | Command | Needs |
|---|---|---|
| Lint | `npm run lint` | |
| JS unit | `npm test` | |
| Script tests | `npm run test:scripts` | |
| Backend unit | `npm run backend:test` | `backend/` installed (`npm run setup`) |
| Swift package | `npm run test:swift` | macOS, no simulator |
| JVM unit | `npm run test:android:unit` | no device |
| Android instrumented | `npm run test:android` | a running emulator or device |
| iOS integration | `npm run test:ios` | the integration app prebuilt, and a simulator |
| End-to-end | `npm run e2e:ios` or `e2e:android`, then `npm run e2e:test` | Maestro, a simulator or emulator |

The workflow files in `.github/workflows/` hold the exact flags and devices CI
uses.

### Android

`test:android` and `test:android:unit` call `scripts/run-instrumented-tests.sh`,
which runs `expo prebuild` for the integration app and then Gradle from
`apps/integration/android`. Call it directly for `--class <TestClass>`,
`--skip-build` (skips the prebuild only) or `--unit-only`.

Boot the emulator you want first. With no device attached the script boots
the alphabetically first AVD (Android Virtual Device), which may be the wrong
API level.

The script runs the module's instrumented tests and then the JVM unit tests.
It does not run the integration app's tests (`ServiceLifecycleTest`,
`ShutdownPathTest`), which CI does run. Run those after a prebuild with:

```bash
cd apps/integration/android && ./gradlew :app:connectedDebugAndroidTest
```

Filtering, report locations and reading logcat are in the
[`android-instrumented-tests` skill](.claude/skills/android-instrumented-tests/SKILL.md).

### iOS

`npm run test:swift` runs `swift test` in `ios/` and needs no simulator.

`npm run test:ios` runs `xcodebuild test` on the integration app. Prebuild the
app first, which also installs its pods and adds the XCTest target:

```bash
cd apps/integration && npx expo prebuild --platform ios
npm run test:ios
```

The script asks for a simulator named `iPhone 16` on the latest installed iOS.
If you don't have one, run the `xcodebuild` command from
`apps/integration/package.json` with a `-destination` that matches a simulator
you do have (`xcrun simctl list devices available`).

### End-to-end tests locally

The e2e app runs the same suite on a local simulator or emulator as CI runs on
BrowserStack, using the same flow, `maestro/e2e.yaml`:

```bash
npm run e2e:ios        # or e2e:android: Release build, installed on a simulator or emulator
npm run e2e:test       # drive it with Maestro
```

Use a Release build. It has no developer menu or error overlays to get in
Maestro's way, and it loads its bundled JS without Metro, so it behaves like
the CI build. There is no dev-client variant of the e2e run: almost all of this
module is native or Node code that needs a full rebuild after a change anyway,
so fast JS reload gains nothing.

On iOS, `expo run:ios` signs the build with your Apple development team, which
the backend needs for Keychain access (the iOS store for secrets). The `.ipa`
CI uploads to BrowserStack is an unsigned build for physical devices and
cannot run on a simulator.

The restart flows (`maestro/fgs-restart.yaml`, `maestro/rootkey-persistence.yaml`)
run the same way: `maestro test maestro/<flow>.yaml`. To run `e2e.yaml` on AWS
Device Farm with your own AWS credentials:

```bash
DEVICEFARM_PROJECT_ARN=arn:aws:devicefarm:us-west-2:<account>:project:<id> \
  scripts/devicefarm/run.sh apps/e2e/android/app/build/outputs/apk/release/app-release.apk low-end
```

The e2e app imports this module through a symlink at
`apps/e2e/node_modules/@comapeo/core-react-native` that points to the repo
root, not through a tsconfig `paths` alias, which would make Metro load the
module twice. `apps/e2e/scripts/link-local-module.js` creates the link; Metro
runs it on start. `tsc` does not load Metro, so if typechecking the e2e app
fails with `Cannot find module '@comapeo/core-react-native…'`, run
`node apps/e2e/scripts/link-local-module.js` first.

For writing and debugging flows, see the
[`maestro-mobile-e2e` skill](.claude/skills/maestro-mobile-e2e/SKILL.md).

## Pull requests and commits

Pull requests are merged with a merge commit through a merge queue, which runs
the required checks on the merged result before it lands. The fast checks run
on every pull request; the heavy native suites and the device e2e run in the
queue. To run the heavy suites on a pull request before queueing it, add the
`run-e2e` label; [docs/TESTING.md](./docs/TESTING.md) explains when each suite
runs ("When the heavy suites run") and how Dependabot and fork pull requests
get their e2e run ("Secrets and the trust boundary").

The release notes are built from merged pull requests, so the pull request
title drives the changelog, not the individual commits. Titles must follow
[Conventional Commits](https://www.conventionalcommits.org/), checked by
`.github/workflows/pr-title.yml`:

```
<type>(<optional scope>): <subject>
```

Allowed types: `feat`, `fix`, `perf`, `docs`, `refactor`, `test`, `chore`,
`ci`, `build`. Use `chore(deps): …` for dependency bumps.

The same workflow sets a changelog label from the title (the mapping is in
its `label` job), and `.github/release.yml` groups the release notes by label:
`feat` under Features, `fix` under Bug Fixes, a `deps` scope under
Dependencies, and a `!` after the type or a `BREAKING CHANGE:` footer in the
description under Breaking Changes. Don't set these labels by hand; edit the
title instead. The exception is a pull request from a fork, which the workflow
cannot label: a maintainer adds the label before merging. Add `skip-changelog`
to leave a pull request out of the release notes.

## Dependency updates

Dependabot opens daily pull requests for the root and `backend/` projects. It
waits three days after a release before proposing it, except for our own
packages (`@comapeo`, `@digidem`, `@mapeo` and `rpc-reflector`), and leaves
major versions to be done by hand. It does not touch `apps/`: the test apps'
versions follow the Expo SDK and are updated with `npx expo install --fix`
during an SDK upgrade.

When one of our own packages is published, its release workflow triggers
`bump-first-party-deps.yml`, which opens a pull request updating the root,
`backend/` and `apps/e2e`. To start it by hand:

```bash
gh workflow run bump-first-party-deps.yml -f package=@comapeo/core
```

`apps/e2e` is included because the e2e specs import `@comapeo/core`'s schema
types and helpers, so the app must test against the version the backend
ships. CI rebuilds the backend bundle; no local rebuild is needed. If
Dependabot opens the `@comapeo/core` bump instead, run the workflow by hand so
`apps/e2e` follows.

The workflow bumps any of our packages that `apps/e2e` depends on directly.
Besides `@comapeo/core` that is `@mapeo/mock-data`, whose patches in
`apps/e2e/patches/` are named for its version: redo them on that bump.

## Releases

Releases are made by `.github/workflows/release.yml`, which wraps
`optic-release-automation-action`:

1. Run the Sentry release smoke check ("Release smoke check" in
   [docs/SENTRY.md](./docs/SENTRY.md)), which confirms that telemetry from a
   test build reaches Sentry.
2. Run the `release` workflow by hand and choose the version bump (`auto`,
   `patch`, `minor`, `major`, or a `pre*` prerelease). It opens a release pull
   request with the generated changelog.
3. Merging that pull request builds and publishes to npm. Publishing runs on
   macOS because the tarball includes the native addons' iOS xcframeworks
   (Apple's multi-architecture library bundles), which only Xcode's tools can
   assemble.

Stable releases publish from `main` under the `latest` npm tag; prereleases
publish under `pre`.
