import assert from "node:assert/strict";
import { test } from "node:test";
import { runDatabaseCommand } from "../db/activation.js";

const admin = "postgresql://postgres:admin@postgres/fusion";
const migrator = "postgresql://migrator:migration@postgres/fusion";
const invalid = { kind: "error", error: { code: "INVALID_MIGRATION_CONFIG" } };

await test("separate the installer, schema migration and publisher logins", async () => {
  const migration = { MIGRATOR_DATABASE_URL: migrator };
  for (const url of [admin, migrator + "?role=postgres", migrator.replace("@postgres", "@outside.test")]) {
    assert.deepEqual(await runDatabaseCommand("migrate", { MIGRATOR_DATABASE_URL: url }), invalid);
  }
  for (const extra of [{ POSTGRES_URL: admin }, { PGHOST: "postgres" }, { DATABASE_URL: "error" }]) {
    assert.deepEqual(await runDatabaseCommand("migrate", { ...migration, ...extra }), invalid);
  }
  assert.deepEqual(
    await runDatabaseCommand("bootstrap", {
      POSTGRES_URL: admin,
      PONDER_PASSWORD: "a".repeat(64),
      FUSION_PASSWORD: "b".repeat(64),
      MIGRATOR_PASSWORD: "a".repeat(64),
      READER_PASSWORD: "c".repeat(64),
    }),
    invalid,
  );
  const candidate = {
    ...migration,
    PONDER_DATABASE_URL: "postgresql://ponder:writer@postgres/other",
    DATABASE_SCHEMA: "ponder_g1",
    CHAIN_SCOPE_ID: "dev",
    INDEX_GENERATION_ID: "g1",
    PONDER_SQL_URL: "http://ponder:42069/sql",
  };
  assert.deepEqual(await runDatabaseCommand("publish", candidate), invalid);
  assert.deepEqual(await runDatabaseCommand("publish", { ...candidate, PONDER_DATABASE_URL: migrator }), invalid);
});
