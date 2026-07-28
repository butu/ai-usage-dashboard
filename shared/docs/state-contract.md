# State contract v2

`shared/state.v2.schema.json` documents State v2. Its top-level fields are
`schemaVersion: 2`, `generatedAt`, `collector`, and `providers`.

Each provider has an `id`, status, stale marker, nullable fetch/usage/detail/
note/reset fields, a `windows` array, and an error. `error` is `null` exactly
when status is `ok`; otherwise it has a supported code and message. Window
currency amounts are numeric `{value, unit}` objects.

`collector/src/state/schema.js` validates the runtime contract without external
dependencies. The only accepted runtime cache schema is V2. A cache with no
`schemaVersion` (V1) or a version greater than 2 is incompatible and is not
migrated.

For an incompatible cache, the extension displays its neutral refresh state
until a collector run writes V2. The collector does not use any prior state
from an incompatible cache. This cache handling does not affect credentials or
GSettings.
