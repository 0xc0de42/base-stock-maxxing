# Fusion backend

The [API entry point](src/indexing/main.ts) serves authenticated catalog,
status, nested review, route and identity requests. The frontend server calls
Fusion directly. Ponder indexes chain events and a separate private reader
collects block-bound observations and handles read-only simulations. Fusion
reads PostgreSQL views and Ponder SQL, subscribes to progress over SSE and
writes application data in `fusion_app`. It has no blockchain RPC transport
or signing credentials.

Use the [local demo](../docs/architecture/FORK-RUNTIME.md) or
[split development stack](../docs/architecture/SPLIT-RUNTIME.md) for
integrated startup. The API requires a verified deployment binding,
role-specific settings, PostgreSQL 16 and published Ponder views. With those
dependencies provisioned, `npm run dev:backend` runs the API alone.
`npm run build:backend` bundles `backend/dist/server.cjs` for
`npm run start:backend`. Run commands from the repository root.

```sh
npm run setup
npm run validate -- backend
npm run test:split
```

See the [indexer fixtures](../docs/architecture/INDEXER-RUNTIME.md) for
integration prerequisites and commands. The [catalog server](../docs/architecture/CATALOG-SERVER.md)
documents API authentication and health. [Source refresh](../docs/architecture/SOURCE-REFRESH.md)
and [basket history](../docs/architecture/NESTED-HISTORY.md) cover partial
data and canonicality.

Route checks are read-only. Only explicit selection on a capable fork can
request verifier registration over the launcher's private socket. The
browser wallet still reviews and signs the user's transaction. Follow
[transaction recovery](../docs/architecture/TRANSACTION-RECOVERY.md) for
uncertain submissions.
