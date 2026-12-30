import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { err, ok } from "@fusion/catalog-contracts";
import { Pool, type PoolClient } from "pg";
import { jsonSetting } from "../../../packages/indexer/src/sources.js";
import { audit, reconcile, type Changes, type Series } from "./audit.mjs";
import { canonical, type Canonical } from "./canonical.mjs";
import {
  checksum,
  checkWindow,
  command,
  eventProof,
  ioFailure,
  manifest,
  readHandoff,
  trailer,
  window,
  type Checked,
  type Handoff,
} from "./model.mjs";

interface Report {
  changes: Changes;
  marks: number;
  windows: number;
  events: number;
  vaults: ReturnType<typeof audit>;
}

const invalid = err({ code: "INVALID_ARCHIVE" } as const);

async function restore(
  db: PoolClient,
  config: Handoff,
  chain: Canonical,
  archive: string,
  expectedDigest: string,
): Promise<Checked<Report>> {
  const input = createReadStream(archive);
  const digest = createHash("sha256");
  input.on("data", (bytes) => digest.update(bytes));
  const lines = createInterface({ input, crlfDelay: Infinity });
  const changes = { inserted: 0, improved: 0, unchanged: 0, retainedComplete: 0 };
  const expected: Series = new Map();
  const actual: Series = new Map();
  let next = config.scope[3];
  let windows = 0;
  let marks = 0;
  let events = 0;
  let phase: "manifest" | "body" | "done" = "manifest";
  try {
    for await (const line of lines) {
      const row = jsonSetting.safeParse(line);
      if (!row.success || phase === "done") return invalid;
      if (phase === "manifest") {
        const identity = manifest.safeParse(row.data);
        if (
          !identity.success ||
          !isDeepStrictEqual(identity.data.scope, config.scope) ||
          !isDeepStrictEqual(identity.data.head, config.head)
        )
          return err({ code: "SCOPE_MISMATCH" });
        phase = "body";
        continue;
      }
      const proof = trailer.safeParse(row.data);
      if (proof.success) {
        const canonicalProof = eventProof(chain.trades.filter((l) => l.blockNumber < next));
        if (!isDeepStrictEqual(canonicalProof, proof.data)) return err({ code: "EVENT_MISMATCH" });
        phase = "done";
        events = proof.data.events;
        continue;
      }
      const parsed = window.safeParse(row.data);
      if (!parsed.success) return invalid;
      const checked = checkWindow(parsed.data, config, next);
      if (checked.kind === "error") return checked;
      const applied = await reconcile(db, config, chain, parsed.data, expected, actual, changes);
      if (applied.kind === "error") return applied;
      windows++;
      marks += parsed.data.marks.length;
      next = parsed.data.head.number + 1;
    }
  } finally {
    lines.close();
    input.destroy();
  }
  if (!windows || phase !== "done" || digest.digest("hex") !== expectedDigest) return invalid;
  // An older or incomplete export must not pass by ignoring existing rows
  // from the same scope, even if they are outside the final sampled window.
  const count = await db.query("SELECT 1 FROM fusion_app.valuation_mark WHERE scope_id=$1 HAVING count(*)=$2", [
    config.scopeId,
    marks,
  ]);
  const at = Date.now();
  const vaults = audit(chain, config.head, actual, at);
  if (count.rowCount !== 1 || !isDeepStrictEqual(audit(chain, config.head, expected, at), vaults))
    return err({ code: "READBACK_MISMATCH" });
  return ok({ changes, marks, windows, events, vaults });
}

async function run(db: PoolClient, config: Handoff, archive: string, expectedDigest: string): Promise<Checked<Report>> {
  // Serialize against publishChainViews and the application mark writer.
  // A new generation does not isolate observations for a serving scope.
  await db.query("LOCK TABLE fusion_app.schema_migration IN EXCLUSIVE MODE");
  await db.query("LOCK TABLE fusion_app.valuation_mark IN SHARE ROW EXCLUSIVE MODE");
  const published = await db.query("SELECT 1 WHERE to_regclass('chain_v1.stream_head') IS NOT NULL");
  if (published.rowCount) {
    const distinct = await db.query(
      "SELECT 1 FROM chain_v1.stream_head HAVING count(*)=1 AND bool_and(scope_id<>$1 AND generation_id<>$2)",
      [config.scopeId, config.generationId],
    );
    if (distinct.rowCount !== 1) return err({ code: "ACTIVE_SCOPE" });
  }
  // Ponder must be stopped for this offline operation. Detect outstanding
  // writes without giving the migrator write or exclusive lock privileges
  // on chain data. The operator keeps the writer paused through commit.
  const writing = async () => {
    const result = await db.query(
      `SELECT 1 FROM pg_locks l JOIN pg_class t ON t.oid=l.relation
       JOIN pg_namespace n ON t.relnamespace=n.oid
       WHERE l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
         AND l.pid<>pg_backend_pid() AND l.mode IN ('RowExclusiveLock','ShareRowExclusiveLock','ExclusiveLock','AccessExclusiveLock')
         AND n.nspname=$1 LIMIT 1`,
      ["ponder_" + config.generationId],
    );
    return result.rowCount === 1;
  };
  if (await writing()) return err({ code: "ACTIVE_SCOPE" });
  const chain = await canonical(db, config);
  if (chain.kind === "error") return chain;
  const result = await restore(db, config, chain.value, archive, expectedDigest);
  return result.kind === "ok" && (await writing()) ? err({ code: "ACTIVE_SCOPE" }) : result;
}

export async function importMarks(
  archive: string,
  handoff: string,
  expectedDigest: string,
  connectionString: string,
): Promise<Checked<Report>> {
  const login = URL.parse(connectionString);
  if (
    !login ||
    login.href !== connectionString ||
    !/^postgres(ql)?:$/.test(login.protocol) ||
    !["127.0.0.1", "postgres"].includes(login.hostname) ||
    login.username !== "migrator" ||
    !login.password ||
    !/^\/[a-zA-Z0-9_-]+$/.test(login.pathname) ||
    /[?#]/.test(connectionString) ||
    !checksum.safeParse(expectedDigest).success
  )
    return err({ code: "INVALID_ARGUMENTS" });
  const config = await readHandoff(handoff);
  if (config.kind === "error") return config;
  try {
    const pool = new Pool({
      connectionString,
      max: 1,
      connectionTimeoutMillis: 5000,
      lock_timeout: 5000,
      statement_timeout: 60000,
    });
    try {
      const db = await pool.connect();
      try {
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        const result = await run(db, config.value, archive, expectedDigest);
        await db.query(result.kind === "ok" ? "COMMIT" : "ROLLBACK");
        return result;
      } finally {
        // A disconnect rolls back any transaction interrupted by an I/O failure.
        db.release(true);
      }
    } finally {
      await pool.end();
    }
  } catch (cause) {
    return ioFailure(cause);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await command(async () => {
    const [, , archive, handoff, sha256] = process.argv;
    const connection = process.env.MIGRATOR_DATABASE_URL;
    if (!archive || !handoff || !sha256 || !connection || process.argv.length !== 5)
      return err({ code: "INVALID_ARGUMENTS" });
    return importMarks(archive, handoff, sha256, connection);
  });
