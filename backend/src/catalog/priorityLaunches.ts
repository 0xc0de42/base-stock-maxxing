import { addressSchema, err, hashSchema, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { decodeClankerIdentity } from "../../../packages/catalog-domain/src/identity";
import type { ClankerIndex, ClankerLaunch, IndexError, IndexResult } from "./indexer/contract";
import { earliestDeploymentBlock } from "./indexer/events";
import type { BaseRpc } from "./indexer/rpc";
import { ingestClankerReceipts } from "./indexer/worker";
import { BASE_CHAIN_ID, CLANKER_TOKENS_URL } from "../config/constants";

const page = z.object({
  data: z.array(z.unknown()).max(20),
  cursor: z.string().min(1).max(4096).nullish(),
  partial: z.literal(false).optional(),
  incomplete: z.literal(false).optional(),
});
const launch = z.object({ tx_hash: hashSchema });
type PageKind = "recent" | "trending" | "oldest";
type PageQuery = { kind: PageKind; cursor: Option<string> } | { kind: "exact"; token: string };

/** Background provider pages, in turn order. Ascending pages walk launches from the earliest
 * deployment upward, so a raised index start block omits them: they would only request receipts
 * below the bound. */
export function providerPageRotation(indexFrom: number): readonly PageKind[] {
  return indexFrom > earliestDeploymentBlock
    ? ["trending", "recent", "recent"]
    : ["trending", "recent", "oldest", "recent", "oldest"];
}

/** Provider pages are scheduling hints only. Successful receipts never advance the historical scan watermark. */
export function priorityLaunches(index: ClankerIndex, rpc: BaseRpc, fetcher: typeof fetch = fetch) {
  const pending = new Map<string, Promise<Result<Option<ClankerLaunch>, IndexError>>>();
  let cooldown = 0;
  async function ingest(query: PageQuery): Promise<Result<Option<string>, IndexError>> {
    if (cooldown > Date.now()) return err({ code: "THROTTLED" });
    const params = new URLSearchParams({
      chainId: String(BASE_CHAIN_ID),
      type: "all",
      limit: "20",
      sortBy: query.kind === "trending" ? "trending" : "deployed-at",
      sort: query.kind === "oldest" ? "asc" : "desc",
    });
    if (query.kind === "exact") params.set("q", query.token);
    else if (query.cursor.kind === "some") params.set("cursor", query.cursor.value);
    try {
      const response = await fetcher(`${CLANKER_TOKENS_URL}?${params}`, {
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
        credentials: "omit",
        headers: { accept: "application/json" },
      });
      if (response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        cooldown = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
        return err({ code: "THROTTLED" });
      }
      if (!response.ok) return err({ code: "RPC_FAILURE" });
      const body = page.safeParse(await response.json());
      if (!body.success) return err({ code: "INVALID_RESPONSE" });
      const candidates = new Map<string, string>();
      for (const row of body.data.data) {
        const identity = decodeClankerIdentity(row);
        const parsed = launch.safeParse(row);
        if (identity.kind === "none" || !parsed.success) continue;
        const token = identity.value.address.toLowerCase();
        if (query.kind !== "exact" || query.token.toLowerCase() === token) candidates.set(token, parsed.data.tx_hash);
      }
      const status = index.reader.status();
      if (status.kind === "error") return status;
      const known = index.reader.lookup(status.value.revision, [...candidates.keys()]);
      if (known.kind === "error") return known;
      for (const entry of known.value) candidates.delete(entry.token);
      if (candidates.size) {
        const saved = await ingestClankerReceipts(index, rpc, [...candidates.values()]);
        if (saved.kind === "error") return saved;
      }
      const next = body.data.cursor;
      if (next && query.kind !== "exact" && query.cursor.kind === "some" && query.cursor.value === next)
        return err({ code: "INVALID_RESPONSE" });
      return ok(next ? some(next) : none());
    } catch (cause) {
      return err({ code: "RPC_FAILURE", cause });
    }
  }
  function lookup(token: string): Result<Option<ClankerLaunch>, IndexError> {
    const status = index.reader.status();
    if (status.kind === "error") return status;
    const found = index.reader.lookup(status.value.revision, [token]);
    if (found.kind === "error") return found;
    return ok(found.value.length ? some(found.value[0]) : none());
  }
  async function exact(address: string): Promise<Result<Option<ClankerLaunch>, IndexError>> {
    if (!addressSchema.safeParse(address).success) return err({ code: "INVALID_QUERY" });
    const token = address.toLowerCase();
    const hit = lookup(token);
    if (hit.kind === "error" || hit.value.kind === "some") return hit;
    const active = pending.get(token);
    if (active) return active;
    if (pending.size >= 4) return err({ code: "THROTTLED" });
    const task = ingest({ kind: "exact", token })
      .then((result): IndexResult<Option<ClankerLaunch>> => {
        if (result.kind === "error") return result;
        const found = lookup(token);
        if (found.kind === "error" || found.value.kind === "some") return found;
        const status = index.reader.status();
        if (status.kind === "error") return status;
        return status.value.complete ? found : err({ code: "INDEXING" });
      })
      .finally(() => pending.delete(token));
    pending.set(token, task);
    return task;
  }
  return {
    ingest,
    exact,
    async drain() {
      await Promise.allSettled(pending.values());
    },
  };
}
