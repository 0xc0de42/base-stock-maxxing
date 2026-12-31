FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
WORKDIR /app

FROM base AS build
COPY package*.json ./
COPY packages/catalog-contracts/package.json ./packages/catalog-contracts/
COPY packages/indexer/package.json ./packages/indexer/
RUN npm ci --no-audit --no-fund
COPY packages/catalog-contracts ./packages/catalog-contracts
COPY packages/catalog-domain/src ./packages/catalog-domain/src
COPY packages/fusion-read/src ./packages/fusion-read/src
COPY packages/http/src ./packages/http/src
COPY packages/indexer ./packages/indexer
COPY backend/src/catalog/cstockPools.json ./backend/src/catalog/cstockPools.json
COPY backend/src/catalog/cstockListing.json ./backend/src/catalog/cstockListing.json
COPY backend/src/catalog/clankerTrending.ts ./backend/src/catalog/clankerTrending.ts
COPY tests/unit/catalog/fixtures/clanker-logs.json ./tests/unit/catalog/fixtures/clanker-logs.json
RUN npm run build:indexer && npm run build:reader && npm run build:migrator && npm prune --omit=dev --no-audit --no-fund

FROM base AS migrator
COPY --from=build /app/backend/dist/migrator.mjs ./
COPY --from=build /app/packages/indexer/db/*.sql ./
USER node
ENTRYPOINT ["node", "migrator.mjs"]

FROM base AS reader
COPY --from=build /app/backend/dist/reader.mjs ./reader.mjs
USER node
# Run Node directly. The base shell entrypoint injects PWD into the worker's strict environment.
ENTRYPOINT ["node", "reader.mjs"]

# Ponder compiles the project from TypeScript at startup. Keep the private
# indexer independent of the demo image, Anvil and the operator tools.
FROM base AS indexer
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/catalog-contracts ./packages/catalog-contracts
WORKDIR /app/packages/indexer
COPY --from=build /app/packages/indexer/*.ts /app/packages/indexer/*.json ./
COPY --from=build /app/packages/indexer/src ./src
# `ponder start` refreshes its type declarations on every boot.
RUN mkdir -p .ponder generated && chown node:node .ponder generated ponder-env.d.ts
USER node
HEALTHCHECK --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:42069/health').then(r => process.exit(r.ok ? 0 : 1))"]
CMD ["/app/node_modules/.bin/ponder", "start", "--hostname", "127.0.0.1"]
