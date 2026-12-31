# Both image indexes include native linux/arm64 (Apple Silicon) and linux/amd64 (Intel).
FROM ghcr.io/foundry-rs/foundry:v1.5.1@sha256:3a70bfa9bd2c732a767bb60d12c8770b40e8f9b6cca28efc4b12b1be81c7f28e AS foundry
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

# Keep compilation independent of application source and dependency changes.
FROM base AS fixtures
COPY contracts/package*.json ./contracts/
RUN npm --prefix contracts ci --no-audit --no-fund
COPY contracts/hardhat.config.js ./contracts/
COPY contracts/contracts ./contracts/contracts
# Hardhat updates its file cache even when the deployment artifacts are current.
RUN npm --prefix contracts run compile && chown -R 10002:10002 contracts/cache

FROM fixtures AS demo
COPY package*.json ./
COPY packages/catalog-contracts/package.json ./packages/catalog-contracts/
COPY packages/indexer/package.json ./packages/indexer/
RUN npm ci --no-audit --no-fund
COPY frontend/package*.json ./frontend/
RUN npm --prefix frontend ci --no-audit --no-fund
COPY --from=foundry /usr/local/bin/anvil /usr/local/bin/anvil
COPY contracts ./contracts
COPY packages/catalog-contracts ./packages/catalog-contracts
COPY frontend ./frontend
COPY packages/catalog-domain ./packages/catalog-domain
COPY packages/indexer ./packages/indexer
COPY packages/fusion-read ./packages/fusion-read
COPY packages/http ./packages/http
COPY backend ./backend
COPY docker ./docker
COPY scripts ./scripts
ENV NODE_OPTIONS="--import=/app/scripts/register.mjs"
COPY tests ./tests
RUN npm run build:backend && npm run build:reader && npm run build:migrator && npm run build:indexer
# The host's boot coordinator. Releases copy it and this image's Node out of the verified image.
RUN node_modules/.bin/esbuild scripts/deploy/host-runtime-main.mts --bundle --platform=node --target=node22 --format=esm --outfile=backend/dist/host-runtime.mjs
# Ponder refreshes generated declarations and its build cache at start.
RUN mkdir -p packages/indexer/.ponder packages/indexer/generated \
    && chown -R 10003:10003 packages/indexer/.ponder packages/indexer/generated packages/indexer/ponder-env.d.ts
# The one page origin that may recover a staging approval. Next.js writes it into the browser bundle; empty means none.
ARG NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN=
RUN cd frontend \
    && node_modules/.bin/esbuild ../scripts/demo/populate-demo.ts --bundle --platform=node --packages=external --outfile=node_modules/.cache/fusion-demo/bot.cjs \
    && node_modules/.bin/esbuild ../scripts/demo/bootstrap.ts --bundle --platform=node --packages=external --outfile=node_modules/.cache/fusion-demo/bootstrap.cjs \
    && node_modules/.bin/esbuild ../scripts/demo/curated/runner.ts --bundle --platform=node --packages=external --outfile=node_modules/.cache/fusion-demo/curated.cjs \
    && npm run build
WORKDIR /app/frontend
CMD ["node", "/app/scripts/frontend.cts", "start"]
