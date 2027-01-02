# Backend for `@comapeo/core-react-native`

The Node.js code that runs inside the app on nodejs-mobile. It starts
`@comapeo/core` and serves it to the React Native side over the sockets
described in [ARCHITECTURE.md](../docs/ARCHITECTURE.md). `loader.mjs` is the
entry point Node starts; it sets up Sentry if configured, then imports
`index.js`.

This directory is a separate npm project with its own lockfile. It is bundled
by `npm run backend:build` from the repository root; see
[BUILD.md](../docs/BUILD.md). `cd backend && npm run build` also works and
writes to `backend/dist/`, which is useful for inspecting the bundle.

## Pinned dependencies

`overrides` in `package.json` force these versions across the whole tree.
Check the reason before removing or bumping one. Any pin on a native addon must
match a release of its `digidem/<name>-nodejs-mobile` prebuild repository, or
the build fails.

| Package | Why |
|---|---|
| `better-sqlite3` | `@comapeo/core` asks for 11.x, which does not compile against Node 24. 13.x uses N-API, and 13.0.3 is the version with a prebuild. |
| `sodium-native` | Held at the newest version with a prebuild (5.1.0). |
| `sodium-universal` | Moves the packages that ask for 4.x onto 5.x, so only one `sodium-native` major ships. |
| `require-addon` | Later versions changed how addons are resolved, and the native modules were no longer found. |
| `hyperbee` | 2.25.0 and later make a read of a blob that has not synced yet hang instead of returning 404 in `@comapeo/core`. 2.24.3 is the last version that passes core's tests. |
| `buffer` | `crc` (via `@comapeo/crypto`) declares `buffer >=6.0.3` as an optional peer dependency; the override keeps one 6.x copy in the tree. |

## Patches

`patches/` holds `patch-package` patches, applied by `postinstall`. The
`typebox` patch replaces `\p{...}` regex escapes, which are a syntax error on
the `lite` runtime because it is built without ICU.
