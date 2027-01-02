# Patches

`patch-package` applies these on `npm install` (the app's `postinstall`). Both
patch `@mapeo/mock-data` 5.0.0, which the specs use to generate documents, so
that it runs under Metro and Hermes. Check whether they are still needed when
that package is upgraded.

## [Inline the CoMapeo geometry JSON schema](./@mapeo+mock-data+5.0.0+001+vendor-geometry-json-schema.patch)

The package loads `@comapeo/geometry/json/geometry.json` through
`createRequire` from Node's `module` built-in, which Metro and Hermes cannot
resolve. The patch replaces that with a copy of the schema.

## [Fix the `dereference-json-schema` import](./@mapeo+mock-data+5.0.0+002+fix-import-from-dereference-json-schema.patch)

Under Metro the default import of `dereference-json-schema` is `undefined`, so
calling `dereferenceSync` on it fails at runtime. The patch uses a namespace
import (`import * as deref`) instead.
