import { err, ok, type Result } from "@fusion/catalog-contracts";
import { Client, escapeIdentifier } from "pg";
import type { IndexerSettings } from "../../settings.js";
import type { Window } from "./window.js";

type Failure = { code: "BASE_WINDOW_MISMATCH" | "BASE_WINDOW_UNAVAILABLE" };

// Ponder hashes the filter heights, which can stay identical when timestamps
// repeat or the pin is replaced. Resuming a schema must also match its hashes,
// original cutoff and hours. A new generation can reuse the same RPC cache.
export async function verifyGeneration(settings: IndexerSettings, window: Window): Promise<Result<void, Failure>> {
  const db = new Client({
    connectionString: settings.databaseUrl,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  const table = escapeIdentifier(settings.databaseSchema) + ".launch_window";
  try {
    try {
      await db.connect();
      const existing = await db.query("SELECT 1 WHERE to_regclass($1) IS NOT NULL", [table]);
      if (existing.rowCount === 0) return ok(undefined);
      const stale = await db.query(
        `
        SELECT 1 FROM ${table} WHERE stream_id='base' AND (
          scope_id<>$1 OR generation_id<>$2 OR hours<>$3 OR cutoff<>$4 OR
          start_block<>$5 OR start_hash<>$6 OR pin_number<>$7 OR pin_hash<>$8 OR pin_timestamp<>$9
        ) LIMIT 1`,
        [
          settings.scopeId,
          settings.generationId,
          window.hours,
          window.cutoff,
          window.start.number,
          window.start.hash,
          window.pin.number,
          window.pin.hash,
          window.pin.timestamp,
        ],
      );
      return stale.rowCount === 0 ? ok(undefined) : err({ code: "BASE_WINDOW_MISMATCH" });
    } finally {
      await db.end();
    }
  } catch (cause) {
    if (cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    return err({ code: "BASE_WINDOW_UNAVAILABLE" });
  }
}
