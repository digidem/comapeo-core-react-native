# CoMapeo Core React Native e2e app

A Release-build Expo app that runs the end-to-end suite on a device. Tapping
"Run tests" runs the Jasmine specs in `src/tests/` inside the app against the
real backend; Maestro flows in `../../maestro/` drive it and read the result.

To run it locally, from the repo root after `npm run setup`:

```bash
npm run e2e:ios        # or e2e:android: Release build, installed on a simulator or emulator
npm run e2e:test       # run maestro/e2e.yaml against it
```

[CONTRIBUTING.md](../../CONTRIBUTING.md) ("End-to-end tests locally") has the
details, and [docs/TESTING.md](../../docs/TESTING.md) covers how CI runs it.

## Notes for maintainers

- `jasmine-core` is pinned to v5: v6 has changes that Metro and Hermes cannot
  handle without extra configuration.
- `patches/` holds `patch-package` fixes that let `@mapeo/mock-data` run under
  Hermes; see [patches/README.md](./patches/README.md).
