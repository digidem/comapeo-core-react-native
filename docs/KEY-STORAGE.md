# Key storage

The device's identity in CoMapeo is a 16-byte **root key**. Native code owns
it: the native side reads it from platform storage on every boot and hands it
to the node backend over the control socket. From it `@comapeo/crypto`
derives a 32-byte **master key** with Argon2id, which is slow and
memory-hungry, so native also caches the master key beside the root key.

The code lives in `android/.../RootKeyStore.kt`, `LegacyRootKeyDecoder.kt`
and `ios/RootKeyStore.swift` (storage), the two `NodeJSService` files
(`sendInitFrame`, `storeMasterKey`), and `backend/lib/parse-init.js`,
`create-key-manager.js` and `master-key-frame.js` (the backend end).

## Rules that must hold

- **The root key is the identity and cannot be replaced.** It backs the
  device's membership of every project it has joined, and project keys on
  disk are encrypted under keys derived from it. A new root key is a new
  device that cannot open its own projects. It is never rotated.
- **Never generate a root key when one exists but cannot be read.** Every
  read failure throws. Generation happens only when the store reports that
  no root key exists.
- **Never generate a root key when the backend's data exists, or when that
  cannot be checked.** Data with no key means the key was lost, and the boot
  fails with phase `rootkey-missing`. See "When the root key is missing".
- **Never back up or transfer the backend's data.** Without the root key,
  which stays on the device, its projects cannot be opened. A directory the
  backend writes under the data directory must be added to both Android
  rules files.
- **Never delete the legacy `expo-secure-store` entry** on Android. It is
  the only on-device copy if the module's own store is lost or corrupted.
- **The master key is a disposable cache.** Any problem with it is logged
  and dropped, and the backend derives it again. It can never fail a boot.
- **Key names, aliases and envelope versions are a compatibility
  contract** with every existing install. See "Changing the storage format".

## Where the keys live

### Android

Both keys sit in the SharedPreferences file `comapeo-core`
(`comapeo-core.xml`), as JSON envelopes encrypted with AES-256-GCM under one
wrapper key in the Android Keystore (the system store for keys that cannot
be exported from the device, held in secure hardware where the device has
it). The constants are in the `RootKeyStore` companion object.

| | Root key | Master key |
|---|---|---|
| Prefs key | `rootkey.v1` | `masterkey.v1` |
| Envelope | `{v, alias, iv, ct}` | same, plus `fp` (root key fingerprint) |
| Wrapper key | `comapeo-rootkey-wrapper-v1` | the same key |

The wrapper key is non-exportable, needs no user authentication, and is
created in StrongBox (a separate security chip) on Android 9+ when the device
has one, falling back to the normal hardware-backed keystore. It does **not**
require the device to be unlocked; see "Decisions".

Only the `:ComapeoCore` service process reads or writes this file. The main
app process never touches the keys.

### iOS

Both keys are Keychain generic-password items (the Keychain is iOS's
encrypted store for secrets). The service is the app's bundle id; the
accounts are `rootkey.v1` (16 raw bytes) and `masterkey.v1` (8-byte
fingerprint followed by the 32-byte key). Both use
`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`: readable once the
device has been unlocked after a reboot, never synced to iCloud Keychain and
never restored onto a different device. No biometrics or access-control
flags. The Keychain encrypts the value, so there is no envelope.

### Backups, restores and reinstalls

Neither the keys nor the backend's data are carried by a backup or a
transfer to another device. A restored or newly set-up phone starts as a new
device and gets its projects by being invited and syncing. See
[DECISIONS.md](./DECISIONS.md#device-data-is-not-backed-up-or-transferred).

**Android.** The module's manifest sets `dataExtractionRules` (Android 12+,
with the same list under `cloud-backup` and `device-transfer`) and
`fullBackupContent` (Android 11 and below). Both exclude:

| Excluded | Why |
|---|---|
| `shared_prefs/comapeo-core.xml` | The key envelopes. The wrapper key never leaves the device, so they cannot be decrypted anywhere else. |
| `shared_prefs/SecureStore.xml` | The `expo-secure-store` file holding the legacy root key. Its Keystore key does not travel either, and a restored entry that cannot be decrypted would fail every boot with phase `rootkey`. |
| `files/sqlite-dbs` | The databases, which hold the project keys encrypted under a key derived from the root key. |
| `files/core-storage` | Hypercore storage for every project, including media. Written under the old device's identity. |
| `files/maps` | The custom background map. Not tied to the identity, but it can be hundreds of megabytes and the user can import it again. |
| `files/nodejs-project` | The backend's code, copied out of the APK again whenever it is missing. |

The compile cache and Node's temporary directory are under `cacheDir`, which
Android never backs up. The module's other preferences files (diagnostics
settings, background timestamps) are still backed up.

The rules reach a host app through the manifest merger, which copies the two
attributes onto the app's `<application>`. A host app that declares its own
rules gets a merge error rather than silently dropping these; the fix is in
the README under ["Android backup rules"](../README.md#android-backup-rules).
`android:allowBackup="false"` is not a substitute: on Android 12+ some
manufacturers still run device-to-device transfer for such apps, and only the
`device-transfer` rules apply to it.

**iOS.** `NodeJSService` sets `isExcludedFromBackup` on the data directory
(`Application Support/comapeo`) every time it is constructed, so the flag is
restored if the directory is ever recreated. The flag covers everything
under the directory. The compile cache is in `Library/Caches`, which is
never backed up. What each route carries:

| Route | Backend data | Keychain items |
|---|---|---|
| iCloud backup | No | Not usable on another device |
| Finder or iTunes backup, encrypted or not | No | Restored only onto the device that made the backup |
| Quick Start direct transfer | Not documented | Not documented |

Apple describes the flag as guidance to the system, not a guarantee, and
documents neither it nor `ThisDeviceOnly` Keychain items for a direct
transfer between two phones; developers have reported `ThisDeviceOnly` items
arriving that way. Treat a direct transfer as able to produce any
combination until it has been tested on devices.

What the user sees afterwards:

- **Neither key nor data arrives** (the expected case on both platforms): a
  first launch. The app generates a new root key and is a new device.
- **The key arrives without the data** (iOS, erasing a phone and restoring
  its own backup; also any iOS reinstall, because Keychain items survive
  uninstalling the app): the same device identity with no projects. See the
  known limitation below.
- **The data arrives without the key**: the boot fails with
  `rootkey-missing`. See "When the root key is missing".

**Known limitation.** A device that keeps its key but loses its data has its
old identity and empty storage. `@comapeo/core` derives the keys of the
hypercores (append-only logs) a device writes to from the root key and the
project key, so if that device is invited back to a project it was in, it
writes from the start of the same hypercores that other devices already hold
entries from. What this does to sync has not been tested.

## Loading the root key

Native loads the root key when the backend sends `started` on the control
socket, in `sendInitFrame()`, and records the load as the `rootkey-load`
boot span.

On Android, `RootKeyStore.loadOrInitialize()` tries three sources in order:

1. **The module's own envelope.** The steady state: one prefs read and one
   keystore decrypt.
2. **The legacy `expo-secure-store` entry**, if there is no envelope. The key
   is decoded, re-wrapped and written to the module's store (see "Migrating
   from expo-secure-store").
3. **Generate** 16 bytes from `SecureRandom`, only when both are absent and
   the backend has no data.

If the envelope exists but cannot be decrypted (for example because some
manufacturers wipe the keystore on a credential reset), the store tries the
legacy entry before giving up. If that recovers the key it is re-wrapped,
the native failure is still reported to Sentry, and the `rootkey.load`
metric records `recovered`. Otherwise the original error is thrown.

On Android every root key write uses `commit()` rather than `apply()`, so the
write is on disk before boot continues, then reads the envelope back and
compares bytes before returning.

On iOS, `loadOrInitialize()` generates a key only on `errSecItemNotFound`,
and only when the backend has no data.
A device that has not been unlocked since reboot returns
`errSecInteractionNotAllowed`, which throws, as does any other Keychain
error or a value of the wrong length.

A root key failure on either platform sets the state to `ERROR` and sends
an `error-native` frame to the backend, which treats it as fatal: it
broadcasts an `error` frame and exits. The phase is `rootkey-missing` for
the case below and `rootkey` for every other failure.

### When the root key is missing

Before generating, the store looks in the backend's database directory,
`sqlite-dbs` inside the data directory native passes to the backend. If
that directory has any entry and no root key was found (on Android, in
neither the module's store nor the legacy one), `loadOrInitialize()` throws
instead of generating: `RootKeyMissingException` on Android,
`RootKeyError.missingWithBackendData` on iOS. Nothing is written, so every
later boot fails the same way.

Only a directory that does not exist, or exists and is empty, counts as no
data. If it exists but cannot be listed, the store throws with phase
`rootkey` and a message saying the data directory could not be read, and the
next boot checks again.

The check cannot fail a real first launch. The backend creates `sqlite-dbs`
only after it has received the root key on the `init` frame, and native
sends that frame only after the key is stored. So a process killed at any
point during first launch leaves either no key and no databases (the next
boot generates), or a stored key (the next boot loads it).

Backup and transfer exclude the backend's data, so an ordinary restore or
phone upgrade does not end here. What is left is a key store wiped while the
data stayed, or data copied onto the device by a route that ignores the
exclusions.

The module cannot recover. Without the root key:

- **The projects cannot be opened, written to or synced.** The project keys
  are stored encrypted under a key derived from the root key, and the
  hypercore storage in `core-storage`, which includes photos and audio, is
  encrypted under the project keys.
- **The SQLite databases can still be read.** They are not encrypted, and
  hold the project names and the indexed copy of each project's records
  (observations, tracks and so on).

Clearing the app's data (on iOS, deleting and reinstalling the app) lets the
device start again as a new one, and destroys anything on it that had not
synced to another device.

The name `sqlite-dbs` is duplicated from `backend/lib/create-comapeo.js` in
both stores; the three must stay the same.

### The init frame

Native sends `{type:"init", rootKey, masterKey?}` with both keys in base64,
then zeroes its byte arrays. The base64 strings stay in memory until garbage
collection. `backend/lib/parse-init.js` validates the frame:

- `rootKey` must be strict base64 of exactly 16 bytes that survives a
  decode/encode round trip. Anything else is fatal.
- `masterKey` is optional and checked the same way for 32 bytes, but a bad
  value is only logged, reported as a Sentry warning and counted. The
  backend then derives the key as if none had been sent.

The backend accepts only the first `init` frame and ignores any later one.

## The master-key cache

Deriving the master key takes 64 MiB of memory and seconds of CPU on a
low-end phone, and the result never changes for a given root key, so it is
computed once per install and cached. The derivation is
`deriveMasterKeyFromRootKey` in `@comapeo/crypto`, which runs libsodium's
`crypto_pwhash` (Argon2id at its interactive limits).

Caching it beside the root key adds no attack surface. Both keys sit in the
same store under the same protection and cross the same socket; anyone who
can read the cached master key can read the root key next to it and derive
the master key anyway. The root key stays the only thing that needs backing
up.

### How the cache fills

1. Native loads the cached master key, if any, and puts it on the init frame.
2. `createKeyManager()` builds one `KeyManager` for the whole backend. With
   a cached key it skips the derivation. Without one it derives inside the
   `boot.master-key-derive` span. Seeing that span on every boot of one
   install means the cache is not being written.
3. On a derive boot the backend sends `{type:"master-key", masterKey}`
   back, before constructing `MapeoManager`. Boot memory peaks during
   construction, which is where low-end Android devices get killed; sending
   first means the next boot still skips the derivation.
4. The frame goes only to the connection that sent `init`, never broadcast.
   On Android the main app process holds a second, read-only control
   connection, and a broadcast would carry the key into that process.
5. Native validates the frame (strict base64 of 32 bytes; `MasterKeyFrame.kt`
   on Android, `NodeJSService.decodeMasterKey` on iOS) and stores it off the
   receive thread, since a keystore write can take longer than the gap
   before `ready`.

The backend passes the master key on to `MapeoManager`, so the derivation
runs at most once per boot and only in the backend process.

### Binding and invalidation

Each cached master key carries a fingerprint: the first 8 bytes of
SHA-256 of the root key it came from. `sendInitFrame()` keeps the fingerprint
after zeroing the root key, so the later `master-key` frame can be bound to
it. On load, an entry whose fingerprint does not match the current root key
is deleted. The fingerprint is not secret: it is a truncated hash of a key
that never leaves the device.

Any root key write also removes the cached master key. On Android this
happens in the same `commit()` (both keys are in one file, so it is atomic).
On iOS the Keychain has no cross-item transactions, so the cache is deleted
before the root key is written; a crash between the two leaves no cache
rather than a stale one.

### Failure modes

Every failure ends with "derive again on the next boot", and that boot sends
a fresh `master-key` frame, so the cache repairs itself.

| Failure | Result |
|---|---|
| Entry unreadable, wrong length or wrong fingerprint | Entry deleted, `masterkey.load` metric, backend derives |
| `masterKey` on the init frame rejected by the backend | Warning and metric, backend derives and sends a replacement |
| Init connection closed before the reply | Backend logs and counts it, no cache entry |
| Reply fails native validation, or arrives with no fingerprint | Frame dropped and logged |
| Cache write or read-back fails | Entry deleted, `masterkey.store` metric |

Native and the backend ship in the same module release, so neither side of
the frame can exist without the other. A build from before the cache ignores
the `masterkey.v1` slot, and a cache written by a newer build is either still
valid or replaced on return.

## Migrating from expo-secure-store

Before this module, the Android app kept the root key in `expo-secure-store`.
`LegacyRootKeyDecoder.kt` reads that entry once, on the first boot of a build
that has `RootKeyStore`; after that the module's envelope takes precedence
and the decoder is reached again only by the recovery path above. Its doc
comment lists the pinned values: the `SecureStore` prefs file, the `__RootKey` key
name under the default `key_v1` service, and how the Keystore alias is
rebuilt from the envelope (the envelope's `keystoreAlias` field holds only
the service name).

The old app stored the root key as a 32-character hex string, and
`expo-secure-store` encrypted that string. The decoder therefore decrypts,
hex-decodes and requires exactly 16 bytes; a wrong encoding would silently
produce a different identity. It throws on the pre-Android-6 `hybrid`
scheme, an unknown scheme, a missing Keystore alias and any decrypt
failure. It never generates.

The legacy entry and its Keystore alias are left in place permanently.

## Changing the storage format

Each of these is a one-line change that breaks every existing install:
renaming the prefs file, prefs key, wrapper alias, Keychain service or
account; changing the wrapper key's generation parameters; changing the
envelope fields or GCM sizes. Some throw on the next boot. Renaming the
Android prefs file or key, or an iOS service or account, can silently
generate a new identity.

To change the format, add a new slot alongside the old one and migrate,
the same way the legacy store is handled. The doc comment on the
`RootKeyStore.kt` constants explains its three version axes (wrapper alias,
prefs key, envelope version) and when to bump each. A changed master-key
format can simply use `masterkey.v2`: the old entry is then ignored and the
cache refills. Issue #45 tracks adding protections against accidental
changes.

## Decisions

**A module-owned store, not `expo-secure-store`.** The foreground service
(an Android service that keeps running with a visible notification) starts
the backend before React Native is loaded, so JS cannot supply the key. And
when `expo-secure-store` cannot decrypt an entry it returns null, deleting
the entry in some cases (`BadPaddingException`). That is reasonable for a
token that can be fetched again; for the root key it is identity loss.
Wrapping it to turn those cases into errors would amount to rewriting it.

**No `setUnlockedDeviceRequired(true)` on the wrapper key** (PR #57). On
some Android versions (at least 12 to 14) a key with this flag cannot be
created on a device with no secure lock screen, which many CoMapeo users
run, and is destroyed if the lock screen is later removed. Both are identity
loss. The flag would also make the key unusable while the screen is locked,
and the service reads the root key on every backend start, including
restarts in the background. The cost of leaving it off is that code running
as the app on a device that has not been unlocked since boot could decrypt
the envelope. The comment at the key's generation says the same; do not add
the flag back.

**No biometrics or user prompts.** The backend must start without user
interaction. The threat this storage addresses is a device stolen at rest,
which the app sandbox and hardware-backed keys cover.

**The backend derives the master key, not native code.** Deriving natively
would need a forked libsodium prebuild exporting extra symbols, a native
target per platform, and contract tests to keep two Argon2 implementations
equivalent. The cost of deriving in the backend is one extra socket frame,
and every way that frame can fail ends in a cache miss.

**Raw bytes, not the legacy hex string.** The native stores hold 16 bytes
on both platforms, so the init frame has one format. Converting the legacy
string once, with a length check and tests, was preferred over carrying a
string/bytes split into the protocol.

**Keys travel over the control socket**, not in the backend's arguments or
environment, where every module can read them for the life of the process
and logs pick them up easily. See [DECISIONS.md](./DECISIONS.md).

## Tests

`android/src/androidTest/.../RootKeyStoreTest.kt` runs the store against a
real Android Keystore, including legacy migration, recovery, the cache and
the missing-key check. `ios/Tests/RootKeyStoreTests.swift` covers the iOS
store: the cache and the missing-key check. `RootKeyErrorInfoTest.kt` and
`ios/Tests/NodeJSServiceTests.swift` check that the service reports
`rootkey-missing`. `BackupRulesTest.kt` checks that the installed manifest
points at the module's rules and that every section excludes each path;
`NodeJSServiceTests.swift` checks the iOS flag.
`MasterKeyFrameTest.kt`, `ios/Tests/NodeJSServiceTests.swift` and the
backend's `parse-init`, `master-key-frame` and `create-key-manager` tests
cover the frames; `master-key-frame.test.mjs` pins the outbound encoding
against the inbound validator. `maestro/rootkey-persistence.yaml` checks on
device that the device ID survives an app restart.
