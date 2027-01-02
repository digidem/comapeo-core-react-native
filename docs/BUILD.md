# Build and native addons

How the embedded Node.js runtime is fetched, how `backend/` is bundled, and how
its native addons (compiled C/C++ Node modules) are packaged and loaded on each
platform. For how the native side and the node backend talk at runtime, see
[ARCHITECTURE.md](./ARCHITECTURE.md). The commands themselves are listed in
[CONTRIBUTING.md](../CONTRIBUTING.md).

The essentials:

- Two steps produce everything the native builds need:
  `npm run download:nodejs-mobile` fetches the Node runtime, and
  `npm run backend:build` (`scripts/build-backend.ts`) bundles the backend and
  lays down the native addons. `npm install` runs neither. Their output is
  generated and, apart from some `NodeMobile.xcframework` metadata, gitignored.
- Native addons ship as ordinary platform libraries: `.so` files in Android's
  `jniLibs/` and one `.xcframework` (Apple's multi-architecture framework
  bundle) per addon on iOS. Each file name carries the addon's version, as
  `<name>__<version>`.
- At bundle time a plugin rewrites every addon loader call to
  `__loadAddon(name, version)`, a small helper that loads the right file with
  `process.dlopen` (Node's call for loading a compiled library). Nothing is
  patched at runtime.
- Which addons ship is decided by `NATIVE_MODULES` in
  `scripts/lib/native-modules.ts`. Their versions come from the backend's
  installed dependency tree. Nothing checks that this list matches the addons
  the bundle actually loads; see [Keeping the addon list right](#keeping-the-addon-list-right).

## The Node runtime

`scripts/download-nodejs-mobile.sh` downloads a release of the
`digidem/nodejs-mobile` fork, `lite` flavour by default
(`NODEJS_MOBILE_FLAVOR=full` fetches the full build). Why this runtime, fork
and flavour are used is recorded in [DECISIONS.md](./DECISIONS.md).

- Android gets `libnode.so` per ABI (CPU architecture) plus the Node headers,
  in `android/libnode/`. iOS gets `ios/NodeMobile.xcframework/`.
- A `.version` file in each target records the tag and source, so a second run
  skips the download. Zips are cached in `/tmp/nodejs-mobile-*.zip`. If a
  download is interrupted, delete the partial zip there before retrying, or
  `unzip` will fail on it.
- The default version is set in the script. `android-tests.yml` and
  `e2e-reusable.yml` set `NODEJS_MOBILE_VERSION`, which overrides it, so a
  runtime bump has to change all three.
- In `ios/NodeMobile.xcframework/` only the binary is gitignored; the
  framework's plists and headers are committed.

`backend:build` reads `android/libnode/include/node/node_version.h`, so it needs
the Android runtime even when you only build for iOS.

## The backend build

`npm run backend:build` first runs `npm ci --no-dry-run --prefix backend`
(through `prebackend:build`; `--no-dry-run` stops `npm pack --dry-run` from
leaking into the nested install). `scripts/build-backend.ts` then:

1. Lists every installed `(name, version)` pair of the modules named in
   `NATIVE_MODULES`, using `npm list --all --parseable --long --production`.
2. Bundles `backend/` with rolldown (a rollup-compatible bundler), using
   `backend/rolldown.config.ts`. It builds twice, once per platform, writing
   straight into `android/src/main/assets/nodejs-project/` and
   `ios/nodejs-project/`. The two builds differ only in the `__loadAddon`
   helper. Each holds `loader.mjs` (the entry point Node starts), `index.mjs`,
   lazily loaded `chunks/`, and the files listed in `STATIC_ASSET_PATHS`.
3. Downloads the prebuilt binary for every pair and target from the addon's
   `digidem/<name>-nodejs-mobile` GitHub release into `nodejs-assets/`
   (scratch, deleted on the next run).
4. Copies each Android binary to
   `android/src/main/jniLibs/<abi>/lib<name>__<version>.so`.
5. Audits every Android `.so`, addons and `libnode.so` alike (see
   [The Android library audits](#the-android-library-audits)).
6. On macOS only, wraps each iOS binary as
   `ios/Frameworks/<name>__<version>.xcframework`. On Linux this step is
   skipped with a message.

The bundle is written at step 2, before the binaries are replaced. If a later
step fails (most often a prebuild that has not been released yet), the tree
holds a new bundle next to the previous build's binaries. Re-run until the
build succeeds before building an app from it.

Bundling details that matter:

- `rollup-plugin-addon-loader.js` does the loader rewrite; see
  [Loading an addon at runtime](#loading-an-addon-at-runtime).
- `resolve.alias` swaps `@node-rs/crc32` (a native addon) for the pure-JS
  `lib/node-rs-crc32-shim.js`, and the npm `undici` for `lib/undici-shim.js`,
  which reuses the copy built into Node 24.
- `smp-noto-glyphs` stays external (not bundled) and is copied whole. It finds
  its glyph files relative to its own `import.meta.url`; bundled, that path
  points at the bundle, the read fails, and the package quietly serves empty
  glyphs, so map labels go blank with no error.
- On Android every `*.gz` file in the output is renamed to `*.gz.keepgz`.
  Android's asset merger silently gunzips any asset ending in `.gz`, with no
  way to opt out. `NodeJSService` strips the suffix when it extracts the files.
  The e2e spec "serves real Noto glyphs, not the empty fallback"
  (`apps/e2e/src/tests/map-server.ts`) covers both of these on a device.
- The pinned dependency overrides and the one dependency patch, with the
  reason for each, are in [backend/README.md](../backend/README.md).

## Where the output goes

| Path | What | In the npm package |
|---|---|---|
| `android/libnode/` | Node runtime and headers for Android | yes |
| `ios/NodeMobile.xcframework/` | Node runtime for iOS | yes |
| `android/src/main/assets/nodejs-project/` | Android bundle and static assets | yes |
| `ios/nodejs-project/` | iOS bundle and static assets | yes |
| `android/src/main/jniLibs/<abi>/` | Android addons | yes |
| `ios/Frameworks/` | iOS addons | yes |
| `*/nodejs-sourcemaps/` | Bundle sourcemaps | yes, but not in the app |

`package.json` `files` is authoritative for what is published.

## Native addons

### Which addons ship

`NATIVE_MODULES` in `scripts/lib/native-modules.ts` names the backend
dependencies that are native addons. It does not list versions: the build
takes every version present in the installed tree, so the lockfile and the
`overrides` in `backend/package.json` decide them. If npm cannot dedupe an
addon, both versions ship, each under its own `<name>__<version>` file.

Every addon is built by its own `digidem/<name>-nodejs-mobile` repository, a
thin wrapper around the shared workflows in
`digidem/nodejs-mobile-bare-prebuilds`, and published as a GitHub release
tagged with the addon's version. The asset name is
`<name>-<version>-<platform>-<arch>.tar.gz` (`getArtifactInfo` in
`scripts/lib/prebuilds.ts`). A version with no release fails the build with a
404. Bumping a dependency that moves an addon to a new version therefore needs
the matching prebuild released first.

All the current addons use N-API, Node's stable binary interface, so one
prebuild serves every Node version. The `usesNapi` flag and the ABI read from
the Node headers exist for an addon that does not; such an addon's asset name
carries `-node-<abi>-`.

Targets are set in `scripts/lib/prebuilds.ts`: three Android ABIs
(`armeabi-v7a`, `arm64-v8a`, `x86_64`) and two iOS slices (device `arm64` and
`arm64` simulator). nodejs-mobile ships no x86_64 simulator slice, so the iOS
simulator build does not run on Intel Macs. `ios/ComapeoCore.podspec` excludes
x86_64 from simulator builds on both the pod and the host app target. Release
simulator builds compile every architecture, and without the exclusion
CocoaPods finds no x86_64 slice to copy, copies nothing, and the build fails on
a missing `NodeMobile.h`.

An entry can set `skipAndroidArchs`. `crc-native` is left out of
`armeabi-v7a`, because its C code reads unaligned memory, which crashes on
32-bit ARM. `crc-universal` then falls back to its JS implementation, so the
missing `libcrc-native__*.so` on that ABI is expected.

### Keeping the addon list right

The loader rewrite applies to any package whose source contains a known loader
call. The packager ships only what `NATIVE_MODULES` names. Nothing compares the
two. If a dependency bump brings in a new addon and it is not added to
`NATIVE_MODULES`, the bundle asks for a file that is not there.

How loudly that fails depends on the addon. `sodium-native`, `udx-native`,
`better-sqlite3` and `rabin-native` are loaded without a fallback, so the
backend fails when it starts and the e2e suite catches it. `crc-native`,
`quickbit-native`, `simdle-native` and `fs-native-extensions` are loaded
inside a `try`, so the backend runs without them: slower, and without file
locking for `fs-native-extensions`. No test notices.

After bumping `@comapeo/core` or any backend dependency, compare the addons
the bundle loads with the ones that were packaged. The
[native-addon-loading skill](../.claude/skills/native-addon-loading/SKILL.md)
has the command.

### Android packaging

`android/build.gradle` adds both `libnode/bin/` and `src/main/jniLibs/` as
`jniLibs` directories, so `libnode.so`, the addons and the JNI bridge (the C++
library through which Kotlin starts Node, built from `android/CMakeLists.txt`)
all end up in the APK's `lib/<abi>/`.

`AndroidManifest.xml` sets `android:extractNativeLibs="false"` and
`build.gradle` sets `useLegacyPackaging false`. Together they keep the
libraries uncompressed and 16 KB-aligned inside the APK, and Android maps them
into memory from there instead of copying them out at install.

The ABIs built are those in the host's `reactNativeArchitectures` Gradle
property that this module also supports. The Android Gradle plugin does not
apply ABI filters to prebuilt `jniLibs`, so `build.gradle` adds explicit
`packagingOptions` excludes for the rest.

### iOS packaging

`scripts/lib/ios-frameworks.ts` turns each `.node` binary into a framework:

- The binary is renamed to `<name>__<version>` inside
  `<name>__<version>.framework/`, next to a minimal `Info.plist`.
- `install_name_tool -id` sets its install name (the name the binary reports
  for itself) to `@rpath/<name>__<version>.framework/<name>__<version>`.
  Without this the app aborts at launch with "image not found", before any
  JS runs.
- `xcodebuild -create-xcframework` joins the device and simulator frameworks.

`CFBundleIdentifier` does not allow underscores, so the bundle ID uses `-` in
place of `__`. Both tools are part of Xcode, which is why this step only runs
on macOS and why the npm package is published from a macOS runner.

`ios/ComapeoCore.podspec` vendors `NodeMobile.xcframework` and
`Frameworks/*.xcframework`. Xcode's standard Embed & Sign build phase copies
them into `<App>.app/Frameworks/` and code-signs them, with no custom script.
The bundle ships as the pod resource `nodejs-project` and is read in place
from the app bundle.

### Loading an addon at runtime

Addons normally find their binary through a loader such as `bindings`,
`node-gyp-build` or `require.addon`, which search `node_modules` for a `.node`
file. On device the binaries are not there. `backend/rollup-plugins/rollup-plugin-addon-loader.js`
replaces each loader call with `__loadAddon(name, version)`. The patterns it
matches are in its `replacements` array; besides the three loaders above there
is one for `better-sqlite3`'s own `getPrebuildPath` resolver. Name and version
come from the `package.json` of the package that owns the file, so a tree with
two versions of an addon gets the right one per caller. The build fails if
`better-sqlite3/lib/binding.js` is left unrewritten, since that only shows up
on a device.

Each platform's bundle starts with its own `__loadAddon`, from
`androidAddonLoaderBanner` and `iosAddonLoaderBanner` in the same file. Both
cache by `<name>__<version>`.

- **Android** dlopens the bare file name `lib<name>__<version>.so`, with no
  path. With `extractNativeLibs="false"` the library is not on disk anywhere,
  so a full path fails. Android's linker resolves a bare name against the
  libraries inside the APK.
- **iOS** dlopens `$NATIVE_LIB_DIR/<name>__<version>.framework/<name>__<version>`.
  `ios/AppLifecycleDelegate.swift` sets `NATIVE_LIB_DIR` to
  `<App>.app/Frameworks` before starting Node, because that directory is not
  on the default library search path.

In the minified bundle the helper is renamed and the strings use backticks, so
search for the arguments, not for `__loadAddon`.

### The Android library audits

Both audits read the `.so` files with a small ELF parser in
`scripts/lib/elf.ts` (ELF is the Linux/Android binary format), so they run
without the Android NDK. Either failure stops the build.

- `scripts/lib/check-16k-alignment.ts` checks that every loadable segment is
  aligned to 16 KB. Google Play requires this, and devices with 16 KB memory
  pages cannot load a library that fails it.
- `scripts/lib/check-android-min-api.ts` checks that every library was built
  for API 24 (the module's `minSdkVersion`) or lower and does not use RELR
  relocations, a compact relocation format that Android before 9 skips
  silently. Either problem makes the library crash on older phones. Its error
  starts "Android min-API audit failed".

A failing audit is fixed in the addon's prebuild repository, not here.

## Android: JS is extracted at first boot

Android cannot hand Node a file path inside the APK, so on the first start
after an install or update `NodeJSService` copies `assets/nodejs-project/` to
`filesDir/nodejs-project/`, removing the `.keepgz` suffixes as it goes. It
compares the package's `lastUpdateTime` with the value stored after the last
complete copy, so an interrupted copy is redone on the next start. iOS reads
the bundle in place.

## Sourcemaps

Each bundle's sourcemaps are moved to a sibling `nodejs-sourcemaps/`
directory, so they ship in the npm package but not in the app.
`@sentry/rollup-plugin` writes a debug ID (an ID derived from the bundle's
content) into each bundle, which is how Sentry matches an error to its map.
Uploading the maps and remapping a stack trace by hand are covered in the
README under ["Uploading debug files"](../README.md#uploading-debug-files).

The backend never runs with Node's `--enable-source-maps`. With it, Node
re-parses the whole map (about 19 MB) every time it formats an error stack.
Measured on Node 18 that cost about 320 ms and 250–470 MB of garbage per error,
enough to stall the event loop for tens of seconds on a low-end device. It has
not been re-measured on Node 24.

## Publishing

`npm publish` runs `prepack`, which runs `write-version.mjs` and
`backend:build`, so the native trees in the package always come from that
build. `write-version.mjs` refuses to release from a dirty working tree.
`release.yml` runs on macOS because a Linux build would publish an empty
`ios/Frameworks/`. The release process is in
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Decisions

**Addons ship as platform libraries, not extracted assets.** Android's
`jniLibs` and iOS frameworks need no first-launch copy, iOS signs them through
the standard Embed & Sign phase, and Android App Bundle per-ABI splits work.

**Dynamic addons, not static linking into libnode.** Linking every addon into
`libnode` would give one binary per platform and save some boot-time dlopen
work (estimated at about 50 ms, never measured on device). Against that: a
separate build of `libnode` that knows every addon's build requirements; every
addon bump becoming a full runtime rebuild; `better-sqlite3`'s large C++ build
in an unproven setting; and a runtime swap would have to pull the addons back
out. Revisit only if boot time or iOS signing gives a concrete reason.

**Rewrite loader calls at build time; no runtime `require` patch.** The rewrite
is deterministic, resolves the version per caller, and the bundle shows
exactly what will load. Rejected: patching `Module.prototype.require` (a second
interception point to debug, and it hides mistakes until the app runs);
`require.extensions['.node']` (misses package-name requires);
`module.register()` and ESM loaders (wrong layer: they do not see CommonJS
`require` or native addon loading); `patch-package` on each loader (duplicates
the plugin against code that changes upstream); and symlinked `.node` files
(puts binaries back on disk). If a new addon uses a loader the plugin cannot
match, extend the plugin first.

**JS is extracted on Android, not loaded from the APK.** nodejs-mobile needs a
file path for the entry script, and the bundle is not self-contained:
`@comapeo/core`'s Drizzle migrations are `.sql` files read from disk, and
`smp-noto-glyphs` reads its own files. The copy happens once per install or
update.

**Versioned file names; no SONAME rewrite.** `<name>__<version>` lets two
versions of an addon coexist. Android loads by file name, so the library's
internal name (its SONAME) can stay as the upstream build set it, with no
step to rewrite it. `__` is used because `@` is untested in framework
and install names; the only exception is the iOS bundle ID, as above.
