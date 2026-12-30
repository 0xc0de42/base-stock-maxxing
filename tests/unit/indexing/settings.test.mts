import assert from "node:assert/strict";
import test from "node:test";
import { parseConsumerSettings } from "../../../backend/src/indexing/settings.js";
import { parseReaderSettings } from "../../../packages/indexer/reader/settings.js";

const shared = { CHAIN_SCOPE_ID: "dev:31337", INDEX_GENERATION_ID: "g1" };
const api = {
  ...shared,
  DATABASE_URL: "postgresql://fusion:secret@127.0.0.1:34567/indexer_fixture",
  PONDER_SQL_URL: "http://127.0.0.1:33015/sql",
};
const reader = {
  ...shared,
  EXPECTED_CHAIN_ID: "31337",
  DATABASE_URL: "postgresql://chain_reader:secret@postgres:5432/indexer_fixture",
  CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
  FUSION_VALUATION_INTERVAL_MS: "60000",
};

await test("Fusion consumes SQL and SSE with its own PostgreSQL role, including on a private service network", () => {
  assert.deepEqual(parseConsumerSettings({ ...api, PATH: "/usr/bin", NODE_ENV: "test" }), {
    kind: "ok",
    value: {
      databaseUrl: api.DATABASE_URL,
      ponderSqlUrl: api.PONDER_SQL_URL,
      scopeId: shared.CHAIN_SCOPE_ID,
      generationId: shared.INDEX_GENERATION_ID,
    },
  });
  assert.equal(
    parseConsumerSettings({
      ...api,
      DATABASE_URL: "postgres://fusion:password%40with%3Aescapes@postgres:5432/service",
      PONDER_SQL_URL: "http://ponder:42069/sql",
    }).kind,
    "ok",
  );
});

await test("the reader uses only the private queue, its own login and a bounded valuation cadence", () => {
  assert.deepEqual(parseReaderSettings(reader), {
    kind: "ok",
    value: {
      databaseUrl: reader.DATABASE_URL,
      scopeId: shared.CHAIN_SCOPE_ID,
      generationId: shared.INDEX_GENERATION_ID,
      chainId: 31337,
      rpcUrl: "http://127.0.0.1:8545",
      valuationIntervalMs: 60_000,
    },
  });
  for (const rpc of [
    "https://base.example",
    "http://127.0.0.1:8546",
    "http://127.0.0.1:18567",
    "http://127.0.0.1:8545/?method=eth_call",
    "http://user:secret@127.0.0.1:8545",
  ]) {
    assert.equal(parseReaderSettings({ ...reader, CHAIN_READER_RPC_URL: rpc }).kind, "error");
  }
  for (const interval of ["14999", "120001", "15e3", ""]) {
    assert.equal(parseReaderSettings({ ...reader, FUSION_VALUATION_INTERVAL_MS: interval }).kind, "error");
  }
  assert.equal(parseReaderSettings({ ...reader, EXPECTED_CHAIN_ID: "8453" }).kind, "error");
});

await test("Fusion rejects node endpoints and alternate origins disguised as Ponder", () => {
  for (const value of [
    "http://127.0.0.1:8545/sql",
    "http://127.0.0.1:8546/sql",
    "http://127.0.0.1:18567/sql",
    "http://127.0.0.1:65536/sql",
    "http://127.0.0.1:0/sql",
    "http://ponder:8545/sql",
    "https://base.example/sql",
    "http://ponder:42069",
    "http://ponder:42069/../sql",
    "http://ponder:42069/sql?secret",
    "http://ponder:42069/sql#secret",
    "http://user:secret@ponder:42069/sql",
    "http://ponder:42069@attacker.example/sql",
  ]) {
    assert.deepEqual(parseConsumerSettings({ ...api, PONDER_SQL_URL: value }), {
      kind: "error",
      error: { code: "INVALID_CONSUMER_SETTINGS", field: "PONDER_SQL_URL" },
    });
  }
});

await test("role allowlists reject injected settings, unknown aliases and ambient PostgreSQL overrides", () => {
  const forbidden = [
    "RPC_URL",
    "RPC_REQUEST_TIMEOUT_MS",
    "RPC_BATCH_MAX_COUNT",
    "RPC_BATCH_STALL_MS",
    "RPC_MAX_IN_FLIGHT",
    "RPC_READS_PER_MINUTE",
    "WALLET_RPC_URL",
    "BASE_FORK_UPSTREAM_RPC_URL",
    "CLANKER_BASE_RPC_URL",
    "PONDER_LOCAL_RPC_URL",
    "PONDER_BASE_RPC_URL",
    "CUSTOM_PROVIDER",
    "HTTP_PROXY",
    "NODE_OPTIONS",
    "STAGE_APPROVAL_REMOVAL",
    "DEPLOYER_PRIVATE_KEY",
    "FUSION_LOCAL_ROUTE_REGISTRATION",
    "FUSION_HISTORY_FILE",
    "CLANKER_INDEX_FILE",
    "FORK_SOCKET",
    "PGUSER",
    "PGOPTIONS",
    "PGHOST",
    "DATABASE_SCHEMA",
    "DATABASE_PRIVATE_URL",
    "DATABASE_VIEWS_SCHEMA",
  ];
  for (const field of [...forbidden, "CHAIN_READER_RPC_URL", "FUSION_VALUATION_INTERVAL_MS"]) {
    assert.deepEqual(parseConsumerSettings({ ...api, [field]: "secret" }), {
      kind: "error",
      error: { code: "INVALID_CONSUMER_SETTINGS", field },
    });
  }
  for (const field of [...forbidden, "PONDER_SQL_URL", "BACKEND_SERVICE_TOKEN", "CATALOG_PORT"]) {
    assert.deepEqual(parseReaderSettings({ ...reader, [field]: "secret" }), {
      kind: "error",
      error: { code: "INVALID_READER_SETTINGS", field },
    });
  }
});

await test("missing or ambiguous connection inputs fail without disclosing a credential", () => {
  for (const [settings, parse] of [
    [api, parseConsumerSettings],
    [reader, parseReaderSettings],
  ] as const) {
    for (const input of [null, [], 0, "env", {}]) assert.equal(parse(input).kind, "error");
    for (const field of Object.keys(settings)) {
      assert.equal(parse({ ...settings, [field]: undefined }).kind, "error");
    }
    for (const field of ["CHAIN_SCOPE_ID", "INDEX_GENERATION_ID"]) {
      for (const value of ["", " x", "a/b", "a".repeat(129), 1]) {
        assert.equal(parse({ ...settings, [field]: value }).kind, "error");
      }
    }
    const database = settings.DATABASE_URL;
    for (const candidate of [
      settings === api ? reader.DATABASE_URL : api.DATABASE_URL,
      database.replace(/\/\/\w+:/, "//migrator:"),
      database.replace(/\/\/\w+:/, "//ponder:"),
      database.replace(/@[^/]+/, "@public.example"),
      database.replace("secret", ""),
      database.replace("secret", "%ff"),
      database.replace("/indexer_fixture", "/"),
      database + "?user=migrator",
      database + "?host=/tmp",
      database + "#secret",
    ]) {
      const result = parse({ ...settings, DATABASE_URL: candidate });
      assert.equal(result.kind, "error");
      assert.equal(result.error.field, "DATABASE_URL");
      assert.doesNotMatch(JSON.stringify(result), /secret/);
    }
  }
});
