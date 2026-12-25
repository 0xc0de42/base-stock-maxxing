import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  addressSchema,
  basketSnapshotSchema,
  err,
  hashSchema,
  ok,
  optionSchema,
  timestampSchema,
  type Result,
} from "@fusion/catalog-contracts";
import { tradeLog, tradeTopics } from "./basketTrades";
import type { BlockRef } from "../../../packages/fusion-read/src/types";

const header = z.object({ number: timestampSchema, hash: hashSchema, timestamp: timestampSchema });
const mark = z.object({
  address: addressSchema,
  factory: addressSchema,
  basket: basketSnapshotSchema,
  method: z.literal("stored-route-spot-backing"),
  backing: optionSchema(z.object({ n: z.string().regex(/^\d+$/), d: z.string().regex(/^[1-9]\d*$/) })),
});
const windowSchema = z.object({
  start: timestampSchema,
  head: header,
  logs: z.array(tradeLog),
  blocks: z.array(header),
  marks: z.array(mark),
});
type HistoryWindow = z.infer<typeof windowSchema>;
export type Mark = z.infer<typeof mark>;
export interface HistorySource {
  block(height: number): Promise<unknown>;
  logs(from: number, to: number, topics: string[]): Promise<unknown>;
}
type HistoryError =
  | { code: "HISTORY_INVALID" | "HEAD_CHANGED" }
  /** The database or the source failed, with what it threw. */
  | { code: "HISTORY_UNAVAILABLE"; cause: unknown };
type HistoryRead = Result<HistoryWindow[], HistoryError>;
const invalid = err({ code: "HISTORY_INVALID" as const });

/** The blocks to cover, the marks sampled at the head, and the file and key that keep both. */
interface HistoryScan {
  file: string;
  key: string;
  start: number;
  head: BlockRef;
  sampled: Mark[];
}

/** The final hash commits its complete ancestry. Rewind whole windows until a verified ancestor survives. */
export async function readWindows(
  source: HistorySource,
  { file, key, start, head, sampled }: HistoryScan,
): Promise<HistoryRead> {
  let marks = sampled;
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS history(scope TEXT, height INTEGER, payload TEXT, PRIMARY KEY(scope,height)) STRICT",
      );
      // Both the registry refresh and a Markets request can sample the same instance.
      // Do not let an older asynchronous scan overwrite another connection's checkpoint.
      const version = () => db.prepare("PRAGMA data_version").get()?.data_version;
      const observed = version();
      const windows: HistoryWindow[] = [];
      let next = start;
      for (const row of db
        .prepare("SELECT payload FROM history WHERE scope=? AND height<=? ORDER BY height")
        .iterate(key, head.number)) {
        if (typeof row.payload !== "string") return invalid;
        const parsed = windowSchema.safeParse(JSON.parse(row.payload));
        if (!parsed.success || parsed.data.start !== next || parsed.data.head.number < next) return invalid;
        windows.push(parsed.data);
        next = parsed.data.head.number + 1;
      }
      const canonical = async (ref: BlockRef) => {
        const block = header.safeParse(await source.block(ref.number));
        return (
          block.success &&
          block.data.number === ref.number &&
          block.data.hash === ref.hash &&
          block.data.timestamp === ref.timestamp
        );
      };
      let last = windows.at(-1);
      while (last && !(await canonical(last.head))) {
        windows.pop();
        last = windows.at(-1);
      }
      if (last?.head.number === head.number) {
        const existing = new Map(last.marks.map((m) => [m.address, m]));
        for (const m of marks) if (!existing.has(m.address) || m.backing.kind === "some") existing.set(m.address, m);
        marks = [...existing.values()];
        windows.pop();
      }
      const from = (windows.at(-1)?.head.number ?? start - 1) + 1;
      const logs: HistoryWindow["logs"] = [];
      const blocks: BlockRef[] = [];
      if (last?.head.number === head.number) {
        logs.push(...last.logs);
        blocks.push(...last.blocks);
      } else {
        for (let i = from; i <= head.number; i += 2000) {
          const end = Math.min(i + 1999, head.number);
          const raw = z.array(tradeLog).safeParse(await source.logs(i, end, tradeTopics));
          if (!raw.success || raw.data.some((l) => l.blockNumber < i || l.blockNumber > end)) return invalid;
          logs.push(...raw.data);
        }
        const heights = [...new Set(logs.map((l) => l.blockNumber))].values();
        await Promise.all(
          Array.from({ length: 6 }, async () => {
            for (const height of heights) {
              const block = header.safeParse(await source.block(height));
              if (block.success && block.data.number === height) blocks.push(block.data);
            }
          }),
        );
        const hashes = new Map(blocks.map((b) => [b.number, b.hash]));
        if (logs.some((l) => hashes.get(l.blockNumber) !== l.blockHash)) return invalid;
      }
      if (!(await canonical(head))) return err({ code: "HEAD_CHANGED" });
      const current = windowSchema.safeParse({ start: from, head, logs, blocks, marks });
      if (!current.success) return invalid;
      db.exec("BEGIN IMMEDIATE");
      if (version() !== observed) {
        db.exec("ROLLBACK");
        return err({ code: "HEAD_CHANGED" });
      }
      db.prepare("DELETE FROM history WHERE scope=? AND height>=?").run(key, from);
      db.prepare("INSERT INTO history VALUES (?,?,?)").run(key, head.number, JSON.stringify(current.data));
      db.exec("COMMIT");
      windows.push(current.data);
      return ok(windows);
    } finally {
      db.close();
    }
  } catch (cause) {
    return err({ code: "HISTORY_UNAVAILABLE", cause });
  }
}
