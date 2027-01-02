import { err } from "@fusion/catalog-contracts";
import { DatabaseError, Pool, type PoolClient } from "pg";
import type { ConsumerError, Outcome, Scope } from "./model.js";

export interface Store extends Scope {
  readonly pool: Pool;
  readonly signal: AbortSignal;
}

/** Catalog reads are long and can overlap, so they never hold the connections
 * that readiness checks and workers need. Each of the three catalog sources has
 * a connection. Other requests can join a running catalog read, so the client
 * also ends a query whose server has stopped answering. */
const limits = {
  control: { max: 2 },
  catalog: { max: 3, query_timeout: 10_000 },
};

export function openPool(
  databaseUrl: string,
  onError: (error: ConsumerError) => void,
  use: keyof typeof limits = "control",
): Pool {
  const pool = new Pool({
    connectionString: databaseUrl,
    ...limits[use],
    connectionTimeoutMillis: 3_000,
    statement_timeout: 5_000,
    lock_timeout: 2_000,
    idle_in_transaction_session_timeout: 10_000,
  });
  pool.on("error", () => onError({ code: "DATABASE_IO", reason: "IDLE_CONNECTION" }));
  return pool;
}

export const consumerKey = "scope_id = $1 AND generation_id = $2 AND stream_id = 'local' AND consumer = 'fusion'";

export async function transaction<T>(store: Store, run: (db: PoolClient) => Promise<Outcome<T>>): Promise<Outcome<T>> {
  if (store.signal.aborted) return err({ code: "STOPPED" });
  try {
    const db = await store.pool.connect();
    let finished = false;
    try {
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const result = await run(db);
      const fenced = store.signal.aborted ? err({ code: "STOPPED" } as const) : result;
      await db.query(fenced.kind === "ok" ? "COMMIT" : "ROLLBACK");
      finished = true;
      return fenced;
    } finally {
      // A client with an interrupted transaction must not re-enter the pool.
      db.release(!finished);
    }
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    if (cause instanceof DatabaseError) {
      return cause.code === "40001" || cause.code === "40P01"
        ? err({ code: "STALE_BATCH" })
        : err({ code: "DATABASE_IO", reason: cause.code ?? "DATABASE_FAILURE" });
    }
    if ("code" in cause && typeof cause.code === "string" && /^E[A-Z0-9]+$/.test(cause.code)) {
      return err({ code: "DATABASE_IO", reason: cause.code });
    }
    // pg also emits plain errors when an in-flight socket or pool wait ends.
    if (/^(Connection terminated|Client .*not queryable|timeout |Query read timeout)/.test(cause.message)) {
      return err({ code: "DATABASE_IO", reason: "CONNECTION_FAILURE" });
    }
    throw cause;
  }
}
