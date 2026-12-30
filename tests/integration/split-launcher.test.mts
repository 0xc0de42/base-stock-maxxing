import assert from "node:assert/strict";
import { test } from "node:test";
import { roleEnvironment } from "../../scripts/indexer/role-env.cts";

test("combined startup isolates API credentials, wallet transports and launcher secrets", () => {
  const source = {
    APP_ENV: "demo",
    DATABASE_URL: "private-fusion-login",
    PONDER_SQL_URL: "http://ponder:42069/sql",
    BACKEND_SERVICE_TOKEN: "local only",
    WALLET_RPC_URL: "http://127.0.0.1:8546",
    RPC_URL: "http://127.0.0.1:8545",
    BACKEND_URL: "http://127.0.0.1:3001",
    BASE_FORK_UPSTREAM_RPC_URL: "archive",
    PONDER_BASE_RPC_URL: "archive",
    FUSION_DEPLOYMENT_FILE: "/demo/indexed.json",
    FUSION_MANIFEST_HASH: "approved",
    MIGRATOR_DATABASE_URL: "installer",
    CHAIN_READER_MANIFEST: "sources",
    PGUSER: "postgres",
    NODE_OPTIONS: "--require=untrusted",
  };
  assert.deepEqual(roleEnvironment("api", source), {
    APP_ENV: "demo",
    BACKEND_SERVICE_TOKEN: "local only",
    DATABASE_URL: "private-fusion-login",
    PONDER_SQL_URL: "http://ponder:42069/sql",
    FUSION_MANIFEST_HASH: "approved",
  });
  assert.deepEqual(roleEnvironment("frontend", source), {
    APP_ENV: "demo",
    BACKEND_SERVICE_TOKEN: "local only",
    WALLET_RPC_URL: "http://127.0.0.1:8546",
    BACKEND_URL: "http://127.0.0.1:3001",
  });
});
