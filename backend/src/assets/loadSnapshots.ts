import { createHash, createHmac, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ASSET_BOOTSTRAP_PAGES,
  ASSET_LOOKAHEAD_PAGES,
  ASSET_PAGE_SIZE,
  assetRowKey,
  decodeAssetRow,
  err,
  none,
  ok,
  some,
  type AssetLoadError,
  type AssetLoadQuery,
  type AssetRow,
  type AssetWireSnapshotV2,
  type ExecutionContext,
  type Result,
} from "@fusion/catalog-contracts";
import { snapshotHeader, invalidData, SNAPSHOT_LIMIT, type AssetView, type Snapshot } from "./load";
import { setBounded } from "../boundedMap";

interface Retained {
  stillEligible?: () => Promise<boolean>;
  response: Snapshot["response"];
  rows: AssetRow[];
  indexed?: AssetView["indexed"];
  cursorKey: Buffer;
  execution: ExecutionContext;
  orderRevision: string;
  watch: ReturnType<typeof createWatchHistory>;
}
export interface SavedSnapshot {
  id: string;
  sources: AssetView["sources"];
}

export function orderRevision(view: AssetView): string {
  if (view.indexed) return view.indexed.orderRevision;
  const digest = createHash("sha256");
  for (const row of view.rows) digest.update(row.identity.address.toLowerCase());
  return digest.digest("hex");
}
export const stale = { code: "STALE_CURSOR" } as const;

const WATCH_HISTORY_LIMIT = 64;
const WATCH_HASH_LIMIT = WATCH_HISTORY_LIMIT * ASSET_PAGE_SIZE;
type Watch = ReadonlyMap<string, string>;

// Unmeasured provider windows roll with the fetch clock. Keep launch-based
// partial starts and independently reported intervals in the comparison.
function windowRevision(metric: AssetRow["volume24h"] | AssetRow["returns"]["1h"]) {
  if (metric.status !== "available" && metric.status !== "stale") return metric;
  const { context, value } = metric;
  if (
    context.source === "fusion" ||
    context.derivation.kind !== "reported" ||
    context.measuredAtMs.kind === "some" ||
    context.block.kind === "some"
  )
    return metric;
  const interval =
    "windowHours" in value ? (value.interval.kind === "some" ? value.interval.value : undefined) : value.interval;
  if (!interval || interval.coverage === "complete" || interval.endMs !== context.fetchedAtMs) return metric;
  const hours = "windowHours" in value ? value.windowHours : 24;
  const nominal = Math.max(0, context.fetchedAtMs - hours * 3_600_000);
  if (interval.coverage === "unknown" && interval.startMs !== nominal) return metric;
  const startMs = interval.coverage === "partial" ? interval.startMs : undefined;
  return { ...metric, value: { ...value, interval: { coverage: interval.coverage, startMs } } };
}

function rowRevision(row: AssetRow): string {
  // Refetching the same observation or retrying a stale fallback does not change the
  // metric. Keep its status, measurement, block, coverage and provenance in the hash.
  const returns = Object.fromEntries(Object.entries(row.returns).map(([key, metric]) => [key, windowRevision(metric)]));
  const content = JSON.stringify(
    { ...row, returns, volume24h: windowRevision(row.volume24h) },
    (key, value: unknown) => (key === "fetchedAtMs" || key === "staleSinceMs" ? undefined : value),
  );
  return createHash("sha256").update(content).digest("hex");
}

/** Checks branch from the caller's last acknowledgement. Never mutate another
 * tab's baseline, and never count an unwatched change as delivered. */
function createWatchHistory(base: string) {
  const initial: Watch = new Map();
  const history = new Map<string, Watch>();
  const get = (revision: string) => (revision === base ? initial : history.get(revision));

  function compare(
    previous: Watch,
    originals: AssetRow[],
    current: AssetRow[],
    ticker?: { dataRevision: string; addresses: string[] },
  ): Result<{ dataRevision: string; rows: AssetRow[] }, AssetLoadError> {
    const baseline = new Map(originals.map((row) => [row.identity.address.toLowerCase(), rowRevision(row)]));
    const next = new Map(previous);
    // A page can be revisited with older prices than the always-visible ticker.
    // Carry forward only the ticker's acknowledged hashes from the last check.
    if (ticker) {
      const latest = get(ticker.dataRevision);
      if (!latest) return err(stale);
      for (const address of ticker.addresses) {
        const key = address.toLowerCase();
        const hash = latest.get(key);
        if (hash) next.set(key, hash);
        else next.delete(key);
      }
    }
    const rows: AssetRow[] = [];
    for (const row of current) {
      const key = row.identity.address.toLowerCase();
      const before = baseline.get(key);
      const after = rowRevision(row);
      if (after === (next.get(key) ?? before)) continue;
      rows.push(row);
      if (after === before) next.delete(key);
      else next.set(key, after);
    }
    if (!next.size) return ok({ dataRevision: base, rows });
    // The normal client has one watch per page. Bound cumulative hashes too if
    // another caller varies its watch set while reusing a revision.
    if (next.size > WATCH_HASH_LIMIT) return err(stale);
    const dataRevision = createHash("sha256")
      .update(JSON.stringify([base, [...next].sort()]))
      .digest("hex");
    history.delete(dataRevision);
    history.set(dataRevision, next);
    let hashes = 0;
    for (const watch of history.values()) hashes += watch.size;
    for (const [id, watch] of history) {
      if (history.size <= WATCH_HISTORY_LIMIT && hashes <= WATCH_HASH_LIMIT) break;
      hashes -= watch.size;
      history.delete(id);
    }
    return ok({ dataRevision, rows });
  }
  return { get, compare };
}

/** Indexes and row observations never change after publication, including during revision checks. */
export function createSnapshotStore(now: () => number) {
  const retained = new Map<string, Retained>();
  function prune() {
    for (const [key, snapshot] of retained) if (snapshot.response.expiresAtMs <= now()) retained.delete(key);
  }
  function save(view: AssetView): Result<SavedSnapshot, AssetLoadError> {
    prune();
    const order = orderRevision(view);
    // Share the same immutable revision across simultaneous visits without extending its expiry.
    for (const [id, previous] of retained) {
      if (
        previous.response.dataRevision === view.dataRevision &&
        previous.orderRevision === order &&
        isDeepStrictEqual(previous.response.query, view.query) &&
        isDeepStrictEqual(previous.execution, view.execution) &&
        previous.response.expiresAtMs - now() > 35_000
      ) {
        retained.delete(id);
        retained.set(id, previous);
        return ok({ id, sources: view.sources });
      }
    }
    if (view.rows.some((row) => decodeAssetRow(row).kind === "error")) return err(invalidData(view.sources));
    const response = snapshotHeader(view, now());
    setBounded(
      retained,
      response.snapshotId,
      {
        stillEligible: view.stillEligible,
        response,
        rows: structuredClone(view.rows),
        indexed: view.indexed,
        cursorKey: randomBytes(32),
        execution: structuredClone(view.execution),
        orderRevision: order,
        watch: createWatchHistory(view.dataRevision),
      },
      SNAPSHOT_LIMIT,
    );
    return ok({ id: response.snapshotId, sources: view.sources });
  }
  function get(id: string, query: AssetLoadQuery) {
    const snapshot = retained.get(id);
    if (!snapshot || snapshot.response.expiresAtMs <= now() || !isDeepStrictEqual(query, snapshot.response.query))
      return undefined;
    return snapshot;
  }
  return { get, save, prune };
}

/** One compact dictionary per reply. References are only shared across the same deployment, fork and revision. */
export function rowRefs(snapshot: Retained, rows: AssetRow[], dictionary: Record<string, AssetRow>) {
  const { response, execution } = snapshot;
  return rows.map((row) => {
    const key = assetRowKey(response.query.scope, execution, response.dataRevision, row.identity.address);
    dictionary[key] = row;
    return key;
  });
}

// The last rank is stable in the pinned order. A fresh per-snapshot key
// binds it to this query, execution, deployment and revision without a map.
function cursor(snapshot: Retained, index: number): string {
  const rank = index * ASSET_PAGE_SIZE - 1;
  const tag = createHmac("sha256", snapshot.cursorKey).update(String(rank)).digest("base64url");
  return Buffer.from(rank + "." + tag).toString("base64url");
}

export function cursorPage(snapshot: Retained, token: string): Result<number, AssetLoadError> {
  const rank = Number(Buffer.from(token, "base64url").toString().split(".")[0]);
  const index = (rank + 1) / ASSET_PAGE_SIZE;
  return Number.isSafeInteger(index) && index >= 0 && cursor(snapshot, index) === token ? ok(index) : err(stale);
}

interface PageRequest {
  /** Index of the first page. */
  start: number;
  count: number;
  /** The reply's dictionary, which receives the rows of these pages. */
  dictionary: Record<string, AssetRow>;
  /** Source health to report. Defaults to the health saved with the snapshot. */
  sources?: AssetView["sources"];
}

export function pages(
  snapshot: Retained,
  { start, count, dictionary, sources = snapshot.response.sources }: PageRequest,
): Result<AssetWireSnapshotV2, AssetLoadError> {
  const { response, execution, orderRevision, rows, indexed } = snapshot;
  const length = indexed?.length ?? rows.length;
  const pageCount = Math.max(1, Math.ceil(length / ASSET_PAGE_SIZE));
  if (start >= pageCount) return err(stale);
  const end = Math.min(pageCount, start + count);
  const from = start * ASSET_PAGE_SIZE,
    to = Math.min(length, end * ASSET_PAGE_SIZE);
  const batch = indexed ? indexed.range(from, to) : ok(rows.slice(from, to));
  if (batch.kind === "error") return batch;
  const pages = Array.from({ length: end - start }, (_, offset) => {
    const index = start + offset;
    const refs = rowRefs(
      snapshot,
      batch.value.slice(offset * ASSET_PAGE_SIZE, (offset + 1) * ASSET_PAGE_SIZE),
      dictionary,
    );
    return { index, cursor: cursor(snapshot, index), refs };
  });
  return ok({
    ...response,
    version: 2,
    execution,
    orderRevision,
    sources,
    pages,
    exhausted: end === pageCount,
    policy: {
      pageSize: ASSET_PAGE_SIZE,
      bootstrapPages: ASSET_BOOTSTRAP_PAGES[response.query.view],
      lookaheadPages: ASSET_LOOKAHEAD_PAGES,
    },
    nextCursor: end < pageCount ? some(cursor(snapshot, end)) : none(),
    previousCursor: start ? some(cursor(snapshot, start - 1)) : none(),
  });
}

/** The client supplies the leading identity, surviving successors, then predecessors in preference order. */
export function anchorPage({ rows, indexed }: Retained, anchors: string[]): Result<number, AssetLoadError> {
  if (indexed) {
    const rank = indexed.anchor(anchors);
    return rank.kind === "error" ? rank : ok(Math.floor(rank.value / ASSET_PAGE_SIZE));
  }
  const positions = new Map(rows.map((row, index) => [row.identity.address.toLowerCase(), index]));
  for (const address of anchors) {
    const index = positions.get(address.toLowerCase());
    if (index !== undefined) return ok(Math.floor(index / ASSET_PAGE_SIZE));
  }
  return ok(0);
}
