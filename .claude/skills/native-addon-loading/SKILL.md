---
name: "native-addon-loading"
description: >-
  Diagnose and fix native (C/C++) Node.js addon loading in this repo's embedded
  nodejs-mobile runtime — the rolled-up backend's `__loadAddon` helper,
  Android `jniLibs/lib<name>__<version>.so` (bare-name dlopen from inside the
  APK), and iOS `<name>__<version>.xcframework` (Embed & Sign into the .app).
  Use when a native module fails to load at runtime, when you see `dlopen`,
  `UnsatisfiedLinkError`, `cannot locate symbol`, `Library not loaded`,
  `image not found`, `code signature`, a 16 KB alignment or "Android min-API
  audit failed" build error, or a prebuild download 404 from
  `scripts/build-backend.ts`; when bumping `@comapeo/core` or another backend
  dependency that may bring in an addon; or when touching `sodium-native`,
  `better-sqlite3`, `crc-native`, `quickbit-native`, `rabin-native`,
  `simdle-native`, `fs-native-extensions`, `udx-native`, the rollup
  addon-loader plugin, `scripts/lib/native-modules.ts`, `jniLibs`, or
  `ios/Frameworks`.
---

# Native addon loading

How the pipeline works is in [docs/BUILD.md](../../../docs/BUILD.md) under
"Native addons". In short: the bundle calls `__loadAddon(name, version)` in
place of each addon loader, Android dlopens `lib<name>__<version>.so` by bare
name from inside the APK, and iOS dlopens
`$NATIVE_LIB_DIR/<name>__<version>.framework/<name>__<version>`. The addons
that ship are those named in `NATIVE_MODULES` in
`scripts/lib/native-modules.ts`; read the list there.

When an addon fails to load, the cause is almost always in that pipeline: a
missing artifact, a version mismatch between bundle and binaries, an ABI
mismatch, or an embedding gap. The prebuilt binaries themselves are rarely at
fault.

## Diagnostic order

Run these from the repository root.

1. **Has the backend been built?** `npm install` does not build it. Run
   `npm run backend:build` (or `npm run setup`), and make sure it finished
   without an error: a failed build can leave a new bundle beside the previous
   build's binaries. Then check the artifact exists:

   ```sh
   ls android/src/main/jniLibs/arm64-v8a/ | grep <name>
   ls ios/Frameworks/ | grep <name>
   ```

2. **Do the bundle and the binaries agree?** The bundle is minified, so the
   helper is renamed and its arguments use backticks. This prints the pairs
   the bundle loads that have no binary, and the binaries it never loads:

   ```sh
   diff \
     <(grep -rhoE '\(`[a-z0-9-]+`,`[0-9]+\.[0-9]+\.[0-9]+`\)' android/src/main/assets/nodejs-project --include='*.mjs' \
       | sed -E 's/^\(`([^`]+)`,`([^`]+)`\)$/\1__\2/' | sort -u) \
     <(ls android/src/main/jniLibs/arm64-v8a | sed -E 's/^lib(.*)\.so$/\1/' | sort)
   ```

   For iOS, use `ios/nodejs-project` and
   `ls ios/Frameworks | sed -E 's/\.xcframework$//' | sort`. No output means
   they match. On `armeabi-v7a` the only expected difference is `crc-native`
   (see False leads).

   A pair the bundle loads with no binary means either the build failed part
   way (rebuild) or the addon is missing from `NATIVE_MODULES` (add it, and
   make sure `digidem/<name>-nodejs-mobile` has a release for that version).
   Run this check after every `@comapeo/core` or backend dependency bump: four
   of the addons fall back to JS or are optional, so a missing one does not
   fail any test.

3. **Read the runtime error.** The dlopen message names the file it could not
   load.

### Android

Node's stdout and stderr go to logcat under the tag `Comapeo:NodeJS`; the
module's Kotlin logs under `ComapeoCore`. The backend runs in the
`<package>:ComapeoCore` process.

```sh
adb logcat | grep -E 'ComapeoCore|Comapeo:NodeJS'
```

- `dlopen failed: library "lib<name>__<version>.so" not found`: the file is
  not in the APK for this ABI. Rebuild the backend, check step 2, and check the
  host's `reactNativeArchitectures` includes the device's ABI.
- `cannot locate symbol` or `is for EM_AARCH64` (or another architecture): the
  binary is for a different ABI than the device, for example an arm64 library
  on an x86_64 emulator. `file android/src/main/jniLibs/<abi>/lib<name>__*.so`
  shows what a binary was built for.
- Build fails in the 16 KB alignment audit or with "Android min-API audit
  failed": the prebuild was linked with the wrong page size, built for an API
  level above 24, or uses RELR relocations. Fix it in
  `digidem/<name>-nodejs-mobile` (the shared workflows are in
  `digidem/nodejs-mobile-bare-prebuilds`), publish a new release, and rebuild.
  Do not raise `minSdkVersion` to get round it.
- `UnsatisfiedLinkError` from Kotlin is about the JNI bridge
  (`libcomapeo-core-react-native.so`) or `libnode.so`, not an addon. Node loads
  addons itself, and their failures appear as JS errors under
  `Comapeo:NodeJS`.

### iOS

- `Library not loaded` or `image not found`: the xcframework was not embedded,
  or its install name is wrong. Check that
  `ios/Frameworks/<name>__<version>.xcframework` exists, that the built
  `<App>.app/Frameworks/` holds `<name>__<version>.framework/`, and that the
  install name matches:

  ```sh
  otool -D ios/Frameworks/<name>__<version>.xcframework/ios-arm64/<name>__<version>.framework/<name>__<version>
  # expect @rpath/<name>__<version>.framework/<name>__<version>
  ```

  The xcframeworks are only built on macOS; a tree built on Linux has an empty
  `ios/Frameworks/`.
- A path starting `undefined/` in the dlopen error: `NATIVE_LIB_DIR` was not
  set. `ios/AppLifecycleDelegate.swift` sets it in `nodeEntryPoint`, before
  Node starts.
- `code signature invalid`: the framework was changed after Xcode signed it,
  or was copied in by hand. Rebuild the app so Embed & Sign runs again.

### Prebuild download fails during the build

A 404 means no `digidem/<name>-nodejs-mobile` release exists for the version
in the tree. Compare `npm ls <name> --prefix backend` with that repository's
releases. Either publish the prebuild first or pin the addon to a released
version through `overrides` in `backend/package.json` (the reasons for the
existing pins are in `backend/README.md`).

## False leads

- **"The addon's C code is broken."** Almost never; see the causes above.
- **`libcrc-native__*.so` missing on `armeabi-v7a`.** Deliberate:
  `crc-native` crashes on 32-bit ARM, so it is skipped there
  (`skipAndroidArchs`) and `crc-universal` uses its JS fallback.
- **Grepping the bundle for `__loadAddon`.** It is renamed by the minifier;
  use the command in step 2.
- **A missing `.node` file or `binding.gyp` in `nodejs-project/`.** They are
  not meant to be there. The rewrite means no addon resolver runs on device.
