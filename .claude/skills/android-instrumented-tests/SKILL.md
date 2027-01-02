---
name: "android-instrumented-tests"
description: >-
  Run this repo's Android test layers and capture device logs. Covers the
  `scripts/run-instrumented-tests.sh` runner (single-class filter, --skip-build,
  --unit-only), the Gradle tasks it wraps on the integration app
  (`:comapeo-core-react-native:connectedDebugAndroidTest` for the module's
  tests, `:app:connectedDebugAndroidTest` for the service-lifecycle tests the
  runner skips), where each kind of test lives, the report paths, and how to
  read logcat for the Kotlin (`ComapeoCore`) and embedded-Node
  (`Comapeo:NodeJS`) tags including the `:ComapeoCore` foreground-service
  process. Use when running, filtering, or debugging Android
  unit/instrumented/androidTest runs, a single Android test class,
  `connectedDebugAndroidTest`, or `adb logcat` for this project.
---

# Android tests and log capture

Setup and the basic commands are in `CONTRIBUTING.md` ("Tests"); what CI runs
is in `docs/TESTING.md`.

## Where the tests live

| Kind | Source | Gradle task (run from `apps/integration/android`) |
|---|---|---|
| JVM unit | `android/src/test/java/com/comapeo/core/` | `:comapeo-core-react-native:testDebugUnitTest` |
| Module instrumented | `android/src/androidTest/java/com/comapeo/core/` | `:comapeo-core-react-native:connectedDebugAndroidTest` |
| Integration-app instrumented | `apps/integration/tests/android/` (package `com.comapeo.core.integration`) | `:app:connectedDebugAndroidTest` |

`expo prebuild` copies the integration-app tests (`ServiceLifecycleTest`,
`ShutdownPathTest`) into the generated `apps/integration/android/app/src/androidTest/`
through the `with-android-tests` plugin; edit the originals. All instrumented
tests run in the integration app (`com.comapeo.core.integration`), whose
backend runs in the `com.comapeo.core.integration:ComapeoCore` process.

## Running

Use Node 24 (`.nvmrc`). Boot the emulator you want first
(`emulator -avd <name> &` then `adb wait-for-device`): with nothing attached
the runner boots the alphabetically first AVD, which is often the wrong API
level.

```sh
npm run test:android:unit                                   # JVM unit, no device
npm run test:android                                        # module instrumented, then JVM unit
./scripts/run-instrumented-tests.sh --class NodeJSIPCTest   # one module class
./scripts/run-instrumented-tests.sh --skip-build            # skip expo prebuild (Gradle still builds)
```

The runner does not run the integration-app tests, although CI does. After a
prebuild, run them directly:

```sh
cd apps/integration/android
./gradlew :app:connectedDebugAndroidTest
./gradlew :app:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=com.comapeo.core.integration.ServiceLifecycleTest
```

`--class X` always becomes `com.comapeo.core.X` on the module task, so it
cannot select an integration-app class.

CI runs both connected tasks on an API 30 `google_atd` x86_64 emulator with
`-PreactNativeArchitectures=x86_64`; pass the same flag locally to build only
the emulator's ABI.

## Reports

- Module instrumented: `android/build/reports/androidTests/`
- Integration-app instrumented: `apps/integration/android/app/build/reports/androidTests/`
- JVM unit: `android/build/reports/tests/`

## Reading logs

Two tags (`android/src/main/java/com/comapeo/core/log.kt`,
`android/src/main/cpp/log.cpp`):

- `ComapeoCore`: the Kotlin layer (module, service, IPC).
- `Comapeo:NodeJS`: the Node backend's stdout and stderr, passed to logcat by
  the JNI layer (the C++ bridge between Kotlin and Node). Backend errors,
  native-addon load failures and JS stack traces show up here.

```sh
adb logcat -c
adb logcat | grep -E 'ComapeoCore|Comapeo:NodeJS'
adb logcat --pid "$(adb shell pidof -s com.comapeo.core.integration:ComapeoCore)"
```

If `pidof` prints nothing, the service process has not started or has already
exited. Look in the `ComapeoCore` tag for "Starting the foreground service" and
for any error before it.

## Pitfalls

- For start-up timing or ANR ("application not responding") work, measure a
  Release build. A debug build's `startForeground` is about ten times slower
  and overstates the risk.
- With several devices attached, set `ANDROID_SERIAL` so Gradle and `adb`
  target the one you mean.
