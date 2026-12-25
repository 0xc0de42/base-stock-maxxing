import { DatabaseSync } from "node:sqlite";
import { err, hashSchema, ok, timestampSchema, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { parseJson } from "../decode";

export interface RegistryStorage {
  file: string;
  chainId: number;
  instanceId?: string;
}
/** The database failed, with what it threw. */
interface StorageFailure {
  code: "REGISTRY_STORAGE";
  cause: unknown;
}
const height = z.number().int().nonnegative();
const rowSchema = z.object({ start: height, end: height, hash: hashSchema, payload: z.string() });
const payloadSchema = z
  .object({ count: height, logs: z.array(z.unknown()), times: z.array(z.tuple([height, timestampSchema])) })
  .refine((payload) => payload.logs.length === payload.count);
interface Window {
  start: number;
  end: number;
  hash: string;
  logs: unknown[];
  times: [number, number][];
}

/** A row is an atomic commit of both a contiguous block range and its raw events.
 * Connections never span an RPC await or outlive a replaced fork reader. */
export function registryStore(storage: RegistryStorage, factory: string, deploymentBlock: number, topic: string) {
  const key = [storage.chainId, factory.toLowerCase(), deploymentBlock, topic, storage.instanceId]
    .filter((part) => part !== undefined)
    .join(":");
  function access<E = never>(work: (db: DatabaseSync) => Result<void, E>): Result<void, E | StorageFailure> {
    try {
      const db = new DatabaseSync(storage.file);
      try {
        return work(db);
      } finally {
        db.close();
      }
    } catch (cause) {
      return err({ code: "REGISTRY_STORAGE", cause });
    }
  }
  return {
    replay(accept: (window: Window) => boolean): Result<void, { code: "REGISTRY_INVALID" } | StorageFailure> {
      return access<{ code: "REGISTRY_INVALID" }>((db) => {
        db.exec(`PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS registry (
            scope TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
            hash TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(scope, start)
          ) STRICT;`);
        let next = deploymentBlock;
        for (const input of db.prepare("SELECT * FROM registry WHERE scope=? ORDER BY start").iterate(key)) {
          const row = rowSchema.safeParse(input);
          if (!row.success || row.data.start !== next || row.data.end < next) return err({ code: "REGISTRY_INVALID" });
          const { start, end, hash } = row.data;
          const payload = parseJson(row.data.payload);
          if (payload.kind === "none") return err({ code: "REGISTRY_INVALID" });
          const parsed = payloadSchema.safeParse(payload.value);
          if (!parsed.success || !accept({ start, end, hash, ...parsed.data }))
            return err({ code: "REGISTRY_INVALID" });
          next = end + 1;
        }
        return ok(undefined);
      });
    },
    rewind(through: number): Result<void, StorageFailure> {
      return access((db) => {
        db.prepare("DELETE FROM registry WHERE scope=? AND (start>? OR end>?)").run(key, through, through);
        return ok(undefined);
      });
    },
    append({ start, end, hash, logs, times }: Window): Result<void, StorageFailure> {
      return access((db) => {
        db.prepare("INSERT INTO registry VALUES (?,?,?,?,?)").run(
          key,
          start,
          end,
          hash,
          JSON.stringify({ count: logs.length, logs, times }),
        );
        return ok(undefined);
      });
    },
  };
}
