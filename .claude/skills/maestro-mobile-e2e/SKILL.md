---
name: "maestro-mobile-e2e"
description: >-
  Write, run and debug this repo's Maestro e2e flows (`maestro/e2e.yaml`,
  `fgs-restart.yaml`, `rootkey-persistence.yaml`) against the `apps/e2e`
  Release app: the testIDs the app exposes, running flows locally on a
  simulator or emulator, how CI runs them on BrowserStack and AWS Device Farm,
  reading failures, and the pitfalls. Use when the user mentions Maestro,
  `maestro test`, a Maestro flow, e2e flows or UI tests in this repo, works on
  files under `maestro/`, `apps/e2e/` or `.github/actions/run-browserstack-maestro/`,
  or is debugging an `e2e / Gate` failure.
---

# Maestro e2e in this repo

The e2e app (`apps/e2e`, app id `com.comapeo.core.e2e`) tests itself:
`src/TestRunner.tsx` runs the Jasmine specs in `src/tests/` in the app, and the
flows in `maestro/` only launch, tap and read testIDs. Put new assertions in a
spec, not a flow. What each flow checks: `docs/TESTING.md` ("The device e2e
suite"). Commands: `CONTRIBUTING.md` ("End-to-end tests locally").

## testIDs

React Native `testID` is Maestro's `id` selector. All are in `apps/e2e/src/`;
the "Run tests" button is matched by its text.

| testID | File | Meaning |
|---|---|---|
| `all-tests-done` | `TestRunner.tsx` | Suite finished, passed or not |
| `all-tests-passed` / `all-tests-failed` | `TestRunner.tsx` | Verdict; the failure text names a timeout or backend `ERROR` |
| `current-spec`, `test-progress` | `TestRunner.tsx` | Spec running now; "N out of M tests passed" |
| `global-errors` | `TestRunner.tsx` | Unhandled errors outside any spec |
| `backend-state-<STATE>` | `BackendStateIndicator.tsx` | Current `state.getState()`, e.g. `backend-state-STARTED` |
| `device-id` | `DeviceIdIndicator.tsx` | `deviceId: <id>`, once the backend answers |

## Running locally

Release builds only: no dev menu or error overlays, no Metro, so the CI flows
run unchanged. Don't add dev-client variants of flows.

```bash
npm run e2e:android            # or e2e:ios: build + install the Release app
npm run e2e:test               # maestro test maestro/e2e.yaml
maestro --device <udid|serial> test maestro/rootkey-persistence.yaml
```

On failure read the debug output whose path Maestro prints (commands log,
screenshots, view hierarchy); `maestro hierarchy` dumps the current screen. On
Android the backend's output is in logcat under `Comapeo:NodeJS`.

## In CI

- **BrowserStack** (`.github/workflows/e2e-reusable.yml`,
  `.github/actions/run-browserstack-maestro/`): `upload-test-suite` zips the
  flows it names, and BrowserStack runs every flow in the zip on each device.
  Add a new flow to that `zip` command. Uses BrowserStack's latest Maestro.
  Retries only when every failed session matches `INFRA_RE`. On failure, read
  the job log's Maestro log tails and the `browserstack-diagnostics-<platform>`
  artifact (device logs, screenshots).
- **AWS Device Farm** (`scripts/devicefarm/`): `e2e.yaml` only, on low-end and
  32-bit Android phones, Maestro pinned in `testspec-android.yml`. Logcat and
  Maestro output are in the `devicefarm-diagnostics` artifact on failure.

Before blaming a change for a failure on one device, run the same flow from
`main` on that device: the low-memory phones are flaky.

## Pitfalls

- Text and `id` selectors are regular expressions; escape `$`, `[`, `(`, `.`.
- `stopApp` force-stops the app; on Android that also kills the `:ComapeoCore`
  backend process. `${maestro.copiedText}` survives it, which is how
  `rootkey-persistence.yaml` compares device ids.
- On iOS `clearState` does not clear the Keychain, so a "clean" launch can
  reuse a root key from an earlier run on that device.
- `e2e.yaml` taps "Run tests" straight after launch, while the backend may
  still be starting; the restart flows wait for `backend-state-STARTED`.
- The flow waits 300 s for `all-tests-done` and the app's watchdog stops the
  suite at 240 s, so a stall still reaches the screenshot. Keep that order.
- Release builds have no global handler for unhandled rejections. The runner's
  `GlobalErrors` catches them; without it the suite hangs with no output.
- BrowserStack's Android proxy captures `127.0.0.1`; the app's
  `withLoopbackProxyBypass` plugin keeps the map-server specs working.
