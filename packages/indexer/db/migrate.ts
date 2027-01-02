import { readFile } from "node:fs/promises";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Client, escapeIdentifier, escapeLiteral } from "pg";
import { z } from "zod";
import { indexId, indexSchema } from "../settings.js";
import { projectionColumns } from "./projection-views.js";

export type MigrationError =
  | { code: "MIGRATION_IO"; operation: "consumer" | "grant" | "publish"; reason: string }
  | { code: "INVALID_MIGRATION_LOGIN" | "INVALID_PUBLICATION" | "UNPROVEN_PUBLICATION" };

type MigrationResult = Result<void, MigrationError>;

// Never let a missing or partial URL fall back to the operator's PG* environment.
function migrationLogin(connectionString: string, role: "ponder" | "migrator"): boolean {
  const url = URL.parse(connectionString);
  return (
    url !== null &&
    /^postgres(ql)?:$/.test(url.protocol) &&
    url.username === role &&
    !!url.password &&
    !!url.hostname &&
    url.pathname.length > 1 &&
    !url.search &&
    !url.hash
  );
}

// Use one short-lived login per operation. No SQL, connection strings or
// untrusted driver messages cross this adapter.
async function transaction(
  operation: "consumer" | "grant" | "publish",
  connectionString: string,
  run: (client: Client) => Promise<MigrationResult>,
): Promise<MigrationResult> {
  try {
    const client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 15_000,
      lock_timeout: 5_000,
    });
    try {
      await client.connect();
      await client.query("BEGIN");
      const result = await run(client);
      await client.query(result.kind === "ok" ? "COMMIT" : "ROLLBACK");
      return result;
    } finally {
      // A disconnect also rolls back a transaction aborted by a driver error.
      await client.end();
    }
  } catch (cause) {
    if (cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    const reason =
      cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : "CONNECTION_FAILURE";
    return err({ code: "MIGRATION_IO", operation, reason });
  }
}

const migrations = [
  [1, "001-consumer.sql"],
  [2, "002-history.sql"],
  [3, "003-reader.sql"],
  [4, "004-routes.sql"],
  [5, "005-reviews.sql"],
  [6, "006-basket-prices.sql"],
  [7, "007-clanker-trending.sql"],
  [8, "008-historical-launches.sql"],
  [9, "009-native-policy.sql"],
  [10, "010-historical-labels.sql"],
  [11, "011-route-spot.sql"],
  [12, "012-stock-check.sql"],
  [13, "013-discovery.sql"],
  [14, "014-proof-hint.sql"],
  [15, "015-registration-reservations.sql"],
  [16, "016-recover-metadata.sql"],
  [17, "017-catalog-summary.sql"],
  [18, "018-clanker-precision.sql"],
] as const;

export async function migrateConsumer(migratorUrl: string): Promise<MigrationResult> {
  if (!migrationLogin(migratorUrl, "migrator")) return err({ code: "INVALID_MIGRATION_LOGIN" });
  return transaction("consumer", migratorUrl, async (db) => {
    await db.query("LOCK TABLE fusion_app.schema_migration IN EXCLUSIVE MODE");
    for (const [version, file] of migrations) {
      const applied = await db.query("SELECT 1 FROM fusion_app.schema_migration WHERE version = $1", [version]);
      if (applied.rowCount === 0) {
        await db.query(await readFile(new URL(file, import.meta.url), "utf8"));
        await db.query("INSERT INTO fusion_app.schema_migration (version) VALUES ($1)", [version]);
      }
    }
    return ok(undefined);
  });
}

const publication = z.strictObject({
  schema: indexSchema,
  scopeId: indexId,
  generationId: indexId,
  throughBlock: z.bigint().nonnegative(),
  throughHash: z.string().regex(/^0x[0-9a-f]{64}$/),
});
export type ChainPublication = z.infer<typeof publication>;

// Deliberately name the approved columns. A new onchain field or a private
// Ponder table must not silently expand the direct-SQL contract.
const columns = {
  ...projectionColumns,
  factory_binding:
    "source_id, version, settlement_token, binding_block, binding_hash, executor, route_policy_version, fork_instance, pin_block, pin_hash, implementation",
  source: "source_id, family, version, emitter, deployment_block, start_block, end_block, anchor_hash, abi_revision",
  native_registration: "event_id, factory, creator, vault, token, pool_id, outstanding_supply, creator_shares, venue",
  stream_head: "from_block, through_block, through_hash, revision",
  checkpoint: "from_block, through_block, through_hash, through_timestamp, previous_hash, log_count, source_counts",
  event_log:
    "event_id, source_id, block_number, block_hash, block_timestamp, transaction_hash, transaction_index, log_index, emitter, kind, topics, data",
  portfolio:
    "vault, source_id, factory, creator, token, creation_event_id, seed_event_id, initial_shares, initial_spend, name, symbol, launch_block, isolated",
  settlement: "event_id, vault, kind, actor, shares, quote, amounts",
};

const baseColumns = {
  launch_window: "hours, cutoff, start_block, start_hash, pin_number, pin_hash, pin_timestamp, factories",
  clanker_launch: "event_id, token, factory, version, position_id, paired, pair_type, pool_id, position, name, symbol",
  source: columns.source + ", origin_chain, rpc_chain",
  stream_head: columns.stream_head,
  checkpoint: columns.checkpoint,
  event_log: columns.event_log,
};

export async function publishChainViews(
  urls: { ponder: string; migrator: string },
  observed: ChainPublication,
): Promise<MigrationResult> {
  const parsed = publication.safeParse(observed);
  if (!parsed.success) return err({ code: "INVALID_PUBLICATION" });
  if (!migrationLogin(urls.ponder, "ponder") || !migrationLogin(urls.migrator, "migrator")) {
    return err({ code: "INVALID_MIGRATION_LOGIN" });
  }
  const { schema, scopeId, generationId, throughBlock, throughHash } = parsed.data;
  const namespace = escapeIdentifier(schema);
  const relations = (["local", "base"] as const).flatMap((stream) =>
    Object.entries(stream === "local" ? columns : baseColumns).map(([name, fields]) => ({
      stream,
      name,
      view: stream === "local" ? name : "base_" + name,
      fields: `scope_id, generation_id, stream_id, ${fields}`,
    })),
  );

  // The view owner needs grantable SELECT on exactly these columns. Only
  // Ponder owns the underlying tables. No write access or sync-table grants.
  const granted = await transaction("grant", urls.ponder, async (db) => {
    await db.query(`GRANT USAGE ON SCHEMA ${namespace} TO migrator`);
    for (const { name, fields } of relations) {
      await db.query(`GRANT SELECT (${fields}) ON ${namespace}.${name} TO migrator WITH GRANT OPTION`);
    }
    return ok(undefined);
  });
  if (granted.kind === "error") return granted;

  return transaction("publish", urls.migrator, async (db) => {
    await db.query("LOCK TABLE fusion_app.schema_migration IN EXCLUSIVE MODE");
    // DDL cannot take bind parameters. Scope values must remain literals in
    // the view definition even when callers change their own session settings.
    const scope = escapeLiteral(scopeId);
    const generation = escapeLiteral(generationId);
    for (const { name, fields, view, stream } of relations) {
      await db.query(`
        CREATE OR REPLACE VIEW chain_v1.${view} WITH (security_barrier = true) AS
        SELECT ${fields} FROM ${namespace}.${name}
        WHERE scope_id = ${scope} AND generation_id = ${generation} AND stream_id = '${stream}'
      `);
      if (stream === "local") await db.query(`GRANT SELECT ON chain_v1.${view} TO fusion, chain_reader`);
    }
    await db.query(`
      CREATE OR REPLACE VIEW chain_ops.active_head WITH (security_barrier = true) AS
      SELECT scope_id, runtime_generation, block_number, block_hash, verified_at, expires_at,
             generation_id, chain_id, profile, instance_id, pin_number, pin_hash,
             deployment_hash, manifest_hash, factory, executor, block_timestamp
      FROM chain_ops.verified_head WHERE scope_id = ${scope} AND generation_id = ${generation}
        AND NOT invalidated AND verified_at <= now() AND expires_at > now()
    `);
    await db.query(`
      CREATE OR REPLACE VIEW chain_ops.canonical_observation WITH (security_barrier = true) AS
      SELECT o.scope_id, o.generation_id, o.runtime_generation, o.manifest_hash,
             o.block_number, o.block_timestamp, o.block_hash, o.asset, o.source,
             o.method, o.argument, o.measured_at, o.raw_value, o.failure
      FROM chain_ops.asset_observation o
      JOIN chain_ops.active_head h USING (scope_id,generation_id,runtime_generation,manifest_hash)
      JOIN chain_v1.checkpoint c ON c.scope_id=o.scope_id AND c.generation_id=o.generation_id
        AND c.stream_id='local' AND c.through_block=o.block_number AND c.through_hash=o.block_hash
        AND c.through_timestamp=o.block_timestamp
      WHERE o.block_number <= h.block_number
        AND (o.block_number < h.block_number OR o.block_hash=h.block_hash)
    `);
    await db.query("GRANT SELECT ON chain_ops.active_head, chain_ops.canonical_observation TO fusion");
    await db.query(await readFile(new URL("./canonical-enrichment.sql", import.meta.url), "utf8"));

    await db.query(await readFile(new URL("./canonical-launches.sql", import.meta.url), "utf8"));
    await db.query(await readFile(new URL("./canonical-routes.sql", import.meta.url), "utf8"));
    await db.query(await readFile(new URL("./canonical-prices.sql", import.meta.url), "utf8"));

    // Compare the caller's HTTP boundary with the candidate in this same
    // transaction. A progressing head is fine. A missing or replaced target
    // rolls back every view, retaining the previous generation.
    const proof = await db.query(
      `
      SELECT 1 FROM chain_v1.stream_head h
      JOIN chain_v1.checkpoint c USING (scope_id, generation_id, stream_id)
      WHERE c.through_block = $1 AND c.through_hash = $2
        AND h.from_block <= c.from_block AND c.from_block <= c.through_block
        AND (h.through_block > c.through_block OR
             (h.through_block = c.through_block AND h.through_hash = c.through_hash))
    `,
      [throughBlock, throughHash],
    );
    return proof.rowCount === 1 ? ok(undefined) : err({ code: "UNPROVEN_PUBLICATION" });
  });
}
