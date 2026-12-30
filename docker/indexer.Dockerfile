FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
WORKDIR /app

FROM base AS build
COPY package*.json ./
COPY packages/catalog-contracts/package.json ./packages/catalog-contracts/
COPY packages/indexer/package.json ./packages/indexer/
RUN npm ci --no-audit --no-fund
COPY packages/catalog-contracts ./packages/catalog-contracts
COPY packages/indexer ./packages/indexer
RUN npm run build:indexer && npm prune --omit=dev --no-audit --no-fund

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
