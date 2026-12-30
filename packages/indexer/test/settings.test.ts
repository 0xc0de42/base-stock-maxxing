import assert from "node:assert/strict";
import test from "node:test";
import { parseIndexerSettings } from "../settings.js";

const fixture = {
  DATABASE_URL: "postgresql://ponder:secret@127.0.0.1:5432/indexer_fixture",
  DATABASE_SCHEMA: "ponder_g1",
  CHAIN_SCOPE_ID: "fixture:31337",
  INDEX_GENERATION_ID: "g1",
  PONDER_LOCAL_RPC_URL: "http://127.0.0.1:8545",
  PONDER_FACTORY_ADDRESS: "0x" + "AB".repeat(20),
  PONDER_FACTORY_BLOCK: "17",
  PONDER_FACTORY_BLOCK_HASH: "0x" + "CD".repeat(32),
};

await test("live and bounded runs preserve an inclusive deployment anchor and canonical identifiers", () => {
  const live = parseIndexerSettings(fixture);
  assert.equal(live.kind, "ok");
  assert.equal(live.value.factory, fixture.PONDER_FACTORY_ADDRESS.toLowerCase());
  assert.equal(live.value.anchorHash, fixture.PONDER_FACTORY_BLOCK_HASH.toLowerCase());
  assert.equal(live.value.startBlock, 17);
  assert.deepEqual(live.value.endBlock, { kind: "none" });
  const bounded = parseIndexerSettings({ ...fixture, PONDER_END_BLOCK: "17" });
  assert.equal(bounded.kind, "ok");
  assert.deepEqual(bounded.value.endBlock, { kind: "some", value: 17 });
});

await test("invalid database identity, source bounds and addresses fail without exposing credentials", () => {
  const failures = {
    DATABASE_URL: [
      "",
      "not a URL",
      "postgresql://fusion:secret@127.0.0.1:5432/indexer_fixture",
      fixture.DATABASE_URL + "?user=migrator",
    ],
    DATABASE_SCHEMA: ["public", "ponder_g1.unsafe", "ponder_sync", "fusion_app", "chain_v1"],
    CHAIN_SCOPE_ID: ["", "with spaces"],
    INDEX_GENERATION_ID: [""],
    PONDER_FACTORY_ADDRESS: ["0x1234", "0x" + "00".repeat(20)],
    PONDER_FACTORY_BLOCK_HASH: ["0x1234", "0x" + "00".repeat(32)],
    PONDER_FACTORY_BLOCK: ["", "00", "-1", "1e4", "9007199254740992"],
    PONDER_END_BLOCK: ["16", "0", "-1", "latest"],
    PONDER_LOCAL_RPC_URL: [
      "http://0.0.0.0:8545",
      "https://example.com",
      "http://127.0.0.1:65536",
      "http://user:secret@127.0.0.1:8545",
      "http://127.0.0.1:8545/secret",
      "http://127.0.0.1:8545?secret",
    ],
  };
  for (const [field, values] of Object.entries(failures)) {
    for (const value of values) {
      const result = parseIndexerSettings({ ...fixture, [field]: value });
      assert.equal(result.kind, "error", field);
      assert.equal(result.error.code, "INVALID_INDEXER_SETTINGS");
      assert.ok(result.error.fields.includes(field));
      assert.doesNotMatch(JSON.stringify(result), /secret/);
    }
  }
});

await test("cross-role settings cannot grant access to another transport, signer or publication schema", () => {
  for (const field of [
    "BASE_FORK_UPSTREAM_RPC_URL",
    "PONDER_BASE_RPC_URL",
    "PONDER_SQL_URL",
    "RPC_URL",
    "RPC_REQUEST_TIMEOUT_MS",
    "CHAIN_READER_RPC_URL",
    "WALLET_RPC_URL",
    "BACKEND_SERVICE_TOKEN",
    "DEPLOYER_PRIVATE_KEY",
    "VERIFIER_SIGNER",
    "FUSION_LOCAL_ROUTE_REGISTRATION",
    "STAGE_APPROVAL_REMOVAL",
    "PGUSER",
    "DATABASE_PRIVATE_URL",
    "DATABASE_VIEWS_SCHEMA",
  ]) {
    const result = parseIndexerSettings({ ...fixture, [field]: "secret" });
    assert.deepEqual(result, { kind: "error", error: { code: "INVALID_INDEXER_SETTINGS", fields: [field] } });
  }
});
