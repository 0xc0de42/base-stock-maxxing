import type { StageMaintenance } from "../maintenance";
import { indexedFork } from "../../assets/indexedFork";
import { err, hashSchema, ok } from "@fusion/catalog-contracts";
import type { BlockRange, ClankerIndex, ClankerLaunch, IndexError, IndexResult } from "./contract";
import { baseRpc, type BaseRpc } from "./rpc";

/** Prioritized receipts add evidence but never advance the range watermark. Unapproved launches
 * below the index start block are not recorded. Receipts found out of scope for the pin (no launch,
 * or only such launches) are remembered and never requested again; failed reads are not. */
export async function ingestClankerReceipts(
  index: ClankerIndex,
  url: string,
  hashes: readonly string[],
): Promise<IndexResult<ClankerLaunch[]>> {
  if (!hashes.every((h) => hashSchema.safeParse(h).success)) return err({ code: "INVALID_QUERY" });
  const requested = [...new Set(hashes.map((h) => h.toLowerCase()))];
  const excluded = index.excluded(requested);
  if (excluded.kind === "error") return excluded;
  const unique = requested.filter((hash) => !excluded.value.has(hash));
  if (!unique.length) return ok([]);
  const rpc = baseRpc(url);
  const checked = await rpc.checkChain();
  if (checked.kind === "error") return checked;
  const launches: ClankerLaunch[] = [];
  for (let i = 0; i < unique.length; i += 3) {
    // Leave capacity for live route checks on rate-limited archive nodes.
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    const decoded = await rpc.receiptBatch(unique.slice(i, i + 3), index.accepts);
    if (decoded.kind === "error") return decoded;
    await rpc.enrich(decoded.value.launches);
    const saved = index.record(decoded.value.launches);
    if (saved.kind === "error") return saved;
    const remembered = index.exclude(decoded.value.excluded);
    if (remembered.kind === "error") return remembered;
    launches.push(...decoded.value.launches);
  }
  return ok(launches);
}

interface ScanResult {
  width: number;
  advanced: boolean;
}
export function createClankerScanner(index: ClankerIndex, rpc: BaseRpc, now: () => number = Date.now) {
  let width = 1000;
  let refreshAt = 0;
  let target = 0;

  async function refresh(): Promise<IndexResult<void>> {
    const checked = await rpc.checkChain();
    if (checked.kind === "error") return checked;
    const head = await rpc.readBlock("latest");
    if (head.kind === "error") return head;
    target = Math.min(head.value.number, indexedFork.number);
    for (;;) {
      const last = index.latest();
      if (last.kind === "error") return last;
      if (last.value.kind === "none") break;
      const checkpoint = last.value.value;
      // A lagging node is insufficient evidence for deleting a previously indexed range.
      if (checkpoint.to > target) return err({ code: "RPC_FAILURE" });
      const canonical = checkpoint.to === head.value.number ? head : await rpc.readBlock(checkpoint.to);
      if (canonical.kind === "error") return canonical;
      if (canonical.value.hash === checkpoint.hash) break;
      const removed = index.rewind(checkpoint.from);
      if (removed.kind === "error") return removed;
    }
    const result = index.observeHead(target);
    if (result.kind === "ok") refreshAt = now() + 30_000;
    return result;
  }

  async function scan(range: BlockRange): Promise<IndexResult<void>> {
    const before = await rpc.readBlock(range.to);
    if (before.kind === "error") return before;
    let events = await rpc.logs(range);
    if (events.kind === "error" && events.error.code === "RANGE_LIMIT" && range.from === range.to)
      events = await rpc.reconcile(before.value);
    if (events.kind === "error") return events;
    await rpc.enrich(events.value);
    const after = await rpc.readBlock(range.to);
    if (after.kind === "error") return after;
    if (before.value.hash !== after.value.hash) return err({ code: "REORG" });
    return index.record(events.value, { ...range, hash: after.value.hash });
  }

  return async (priorityBlock: number | "historical" = Number.MAX_SAFE_INTEGER): Promise<IndexResult<ScanResult>> => {
    if (now() >= refreshAt) {
      const refreshed = await refresh();
      if (refreshed.kind === "error") return refreshed;
    }
    let size = width;
    for (;;) {
      const selected = index.nextRange(size, priorityBlock, now());
      if (selected.kind === "error") return selected;
      if (selected.value.kind === "none") return ok({ width, advanced: false });
      const range = selected.value.value;
      const result = await scan(range);
      if (result.kind === "ok") return ok({ width, advanced: true });
      const reason = result.error;
      if (range.to > range.from && (reason.code === "RANGE_LIMIT" || reason.code === "TIMEOUT")) {
        const length = range.to - range.from + 1;
        size = Math.floor(length / 2);
        if (reason.code === "RANGE_LIMIT" && reason.limit.kind === "some" && reason.limit.value < length)
          size = width = reason.limit.value;
        continue;
      }
      if (reason.code === "REORG") refreshAt = 0;
      const saved = index.failed(range, reason, now() + 60_000);
      return saved.kind === "error" ? saved : result;
    }
  };
}

/** Only one scan can be in flight. Alternate the head, fork vicinity and historical
 * coverage. A forward tail cannot starve historical reads on range-capped providers. */
export function startClankerWorker(
  index: ClankerIndex,
  url: string,
  onError: (error: IndexError) => void,
  priorityBlock = indexedFork.number,
  maintenance?: StageMaintenance,
): { stop(): Promise<void> } {
  const scan = createClankerScanner(index, baseRpc(url));
  let stopped = false,
    iteration = 0,
    delay = 1000;
  let timer: NodeJS.Timeout | undefined;
  let active = Promise.resolve();
  async function tick(): Promise<void> {
    if (stopped) return;
    const turn = iteration++ % 3;
    const priority = turn === 1 ? priorityBlock : turn === 2 ? "historical" : Number.MAX_SAFE_INTEGER;
    const result = await scan(priority);
    if (stopped) return;
    if (result.kind === "error") {
      onError(result.error);
      delay = Math.min(120_000, Math.max(result.error.code === "THROTTLED" ? 15_000 : 2_000, delay * 2));
    } else {
      delay = result.value.advanced ? 1_000 : 10_000;
    }
    schedule(maintenance ? Math.max(delay, 15_000) : delay);
  }
  function schedule(ms: number) {
    if (stopped) return;
    timer = setTimeout(run, ms);
    timer.unref();
  }
  function run() {
    active = (
      maintenance
        ? maintenance.tryRun(tick).then((ran) => {
            if (!ran) schedule(3_000);
          })
        : tick()
    ).catch(() => {
      onError({ code: "UNEXPECTED" });
      schedule(30_000);
    });
  }
  if (maintenance) schedule(10_000);
  else run();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
