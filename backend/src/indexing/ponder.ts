import { err, ok, type Option } from "@fusion/catalog-contracts";
import { and, asc, createClient, eq, gt, or, type Client } from "@ponder/client";
import { z } from "zod";
import {
  checkpoint,
  eventLog,
  parseHead,
  sameScope,
  type Checkpoint,
  type ConsumerError,
  type EventLog,
  type Head,
  type Outcome,
  type Position,
  type Scope,
} from "./model.js";
import * as schema from "./schema.js";
import type { ConsumerSettings } from "./settings.js";

type Ponder = Client<typeof schema>;
type Relation = typeof schema.streamHead | typeof schema.checkpoint | typeof schema.eventLog;

function scoped(table: Relation, scope: Scope) {
  return and(eq(table.scopeId, scope.scopeId), eq(table.generationId, scope.generationId), eq(table.streamId, "local"));
}

function heads(db: Ponder["db"], scope: Scope) {
  const h = schema.streamHead;
  return db
    .select()
    .from(h)
    .where(scoped(h, scope))
    .orderBy(asc(h.scopeId), asc(h.generationId), asc(h.streamId))
    .limit(2);
}

export async function withDeadline<T>(
  work: Promise<Outcome<T>>,
  ms: number,
  error: ConsumerError,
): Promise<Outcome<T>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Outcome<T>>((resolve) => {
    timer = setTimeout(() => resolve(err(error)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class PonderReader {
  private readonly client: Ponder;
  private readonly outstanding = new Set<Promise<unknown>>();

  constructor(
    private readonly settings: ConsumerSettings,
    private readonly timeoutMs: number,
    private readonly signal: AbortSignal,
  ) {
    this.client = createClient(settings.ponderSqlUrl, { schema });
  }

  subscribe(wake: () => void, failed: (error: ConsumerError) => void): () => void {
    const subscription = this.client.live(
      (db) => heads(db, this.settings),
      (rows: unknown) => {
        const result = parseHead(rows, this.settings);
        // An empty set is significant. Confirm it on a fresh read, never
        // infer a deletion or rewind from the subscription.
        if (result.kind === "error" && result.error.code !== "HEAD_UNAVAILABLE") failed(result.error);
        else wake();
      },
      () => failed({ code: "PONDER_DISCONNECTED" }),
    );
    return subscription.unsubscribe;
  }

  // The 0.18 client cannot abort reads. Fence late results and bound the
  // number still in flight across timeouts or a broken upstream proxy.
  private async read(query: Promise<unknown>): Promise<Outcome<unknown>> {
    if (this.signal.aborted) return err({ code: "STOPPED" });
    if (this.outstanding.size >= 2) return err({ code: "READ_TIMEOUT" });
    const work = query.then(
      (rows) => ok(rows),
      () => err({ code: "PONDER_READ" } as const),
    );
    this.outstanding.add(work);
    work.then(
      () => this.outstanding.delete(work),
      () => this.outstanding.delete(work),
    );
    const result = await withDeadline(work, this.timeoutMs, { code: "READ_TIMEOUT" });
    return this.signal.aborted ? err({ code: "STOPPED" }) : result;
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.outstanding);
  }

  async head(): Promise<Outcome<Head>> {
    const result = await this.read(heads(this.client.db, this.settings));
    return result.kind === "error" ? result : parseHead(result.value, this.settings);
  }

  async readyHead(): Promise<Outcome<Head>> {
    if (this.signal.aborted) return err({ code: "STOPPED" });
    const deadline = AbortSignal.timeout(this.timeoutMs);
    try {
      const response = await fetch(new URL("/ready", this.settings.ponderSqlUrl), {
        signal: AbortSignal.any([this.signal, deadline]),
        redirect: "error",
        cache: "no-store",
      });
      await response.body?.cancel();
      if (response.status !== 200) return err({ code: "PONDER_NOT_READY" });
    } catch {
      if (this.signal.aborted) return err({ code: "STOPPED" });
      return err({ code: deadline.aborted ? "READ_TIMEOUT" : "PONDER_READ" });
    }
    return this.head();
  }

  async checkpoint(block: bigint): Promise<Outcome<Checkpoint>> {
    const c = schema.checkpoint;
    const rows = await this.read(
      this.client.db
        .select()
        .from(c)
        .where(and(scoped(c, this.settings), eq(c.throughBlock, block.toString())))
        .limit(2),
    );
    if (rows.kind === "error") return rows;
    const parsed = z.array(checkpoint).length(1).safeParse(rows.value);
    if (!parsed.success) return err({ code: "INVALID_CHECKPOINT" });
    const row = parsed.data[0];
    return sameScope(row, this.settings) && row.throughBlock === block ? ok(row) : err({ code: "INVALID_CHECKPOINT" });
  }

  async logs(target: Checkpoint, after: Option<Position>, limit: number): Promise<Outcome<EventLog[]>> {
    const e = schema.eventLog;
    const keyset =
      after.kind === "some"
        ? or(
            gt(e.transactionIndex, after.value.transactionIndex),
            and(eq(e.transactionIndex, after.value.transactionIndex), gt(e.logIndex, after.value.logIndex)),
          )
        : undefined;
    // Ponder's HTTP cache keys include query parameters. Never reuse the
    // same key for competing branches at a single height.
    const result = await this.read(
      this.client.db
        .select()
        .from(e)
        .where(
          and(
            scoped(e, this.settings),
            eq(e.blockNumber, target.throughBlock.toString()),
            eq(e.blockHash, target.throughHash),
            keyset,
          ),
        )
        .orderBy(asc(e.blockNumber), asc(e.transactionIndex), asc(e.logIndex))
        .limit(limit),
    );
    if (result.kind === "error") return result;
    const parsed = z.array(eventLog).max(limit).safeParse(result.value);
    return parsed.success ? ok(parsed.data) : err({ code: "INVALID_PAGE" });
  }
}
