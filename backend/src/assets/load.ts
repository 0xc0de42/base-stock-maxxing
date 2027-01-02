import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import {
  ASSET_BUFFER_PAGES,
  ASSET_PAGE_SIZE,
  decodeAssetLoadRequest,
  decodeAssetLoadResponse,
  err,
  none,
  ok,
  some,
  type ExecutionContext,
  type Result,
  type AssetLoadError,
  type AssetLoadHttpResponse,
  type AssetLoadQuery,
  type AssetLoadResponse,
  type AssetRow,
  type AssetSource,
} from "@fusion/catalog-contracts";
import type { AssetCollection, CollectionRead } from "./collection";
import { unavailableSource } from "./sourceHealth";
import { setBounded } from "../boundedMap";

export const SNAPSHOT_TTL_MS = 300_000;
export const SNAPSHOT_LIMIT = 32;
const sorts = ["interleaved-discovery", "newest", "name"] as const;
export interface Snapshot {
  eligibilityRevision?: string;
  response: Omit<AssetLoadResponse, "pages" | "nextCursor" | "exhausted">;
  rows: AssetRow[];
  cursors: string[];
}
const identity = (row: AssetRow) => `${row.identity.chainId}:${row.identity.address.toLowerCase()}`;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const bySymbol = (a: AssetRow, b: AssetRow) =>
  compare(a.metadata.symbol.toLowerCase(), b.metadata.symbol.toLowerCase()) || compare(identity(a), identity(b));

/** Keep the original Clanker-only query available for existing callers. */
export function isTrendingPickerQuery({ view, sort, filters: { sources } }: AssetLoadQuery): boolean {
  return (
    view === "picker" &&
    sort === "provider-trending" &&
    sources.includes("clanker") &&
    sources.every((source) => source === "clanker" || source === "stocks")
  );
}

const blockedStock = (row: AssetRow) =>
  row.classification === "stock-token" && row.capabilities.status === "unavailable";

export function orderedRows(
  { rows, clankerRanking = [], rankedCount = 0, registrationPositions }: AssetCollection,
  query: AssetLoadQuery,
): AssetRow[] {
  const needle = query.filters.search.trim().toLowerCase();
  const exact = /^0x[0-9a-f]{40}$/.test(needle);
  const composition = query.filters.composition ?? "all";
  const selected = rows.filter(
    (row) =>
      (composition === "all" ||
        (row.extension.kind === "fusion" && row.extension.basket?.composition === composition)) &&
      (query.view !== "discover" || row.classification === "fusion-portfolio") &&
      row.provenance.some((source) => query.filters.sources.includes(source)) &&
      (exact
        ? row.identity.address.toLowerCase() === needle
        : !needle ||
          [
            row.identity.address,
            row.metadata.name,
            row.metadata.symbol,
            ...(row.classification === "stock-token" ? ["cstocks"] : []),
          ].some((value) => value.toLowerCase().includes(needle))),
  );
  // Stocks that can't be bought follow everything else in every order.
  const open = selected.filter((row) => !blockedStock(row)),
    blocked = selected.filter(blockedStock).sort(bySymbol);
  if (query.sort === "provider-trending") {
    const byAddress = new Map(
      open.filter((row) => row.provenance.includes("clanker")).map((row) => [row.identity.address.toLowerCase(), row]),
    );
    // Split before filtering so a search never promotes an unranked token into the feed.
    const matching = (address: string) => byAddress.get(address.toLowerCase()) ?? [];
    const top = clankerRanking.slice(0, rankedCount).flatMap(matching);
    const ranked = clankerRanking.slice(rankedCount).flatMap(matching);
    // Reserve dual-listed identities for their Clanker slot so the stock queue cannot promote them.
    const reserved = new Set([...top, ...ranked].map(identity));
    const stocks = query.filters.sources.includes("stocks")
      ? open.filter((row) => row.provenance.includes("stocks") && !reserved.has(identity(row))).sort(bySymbol)
      : [];
    return [...top, ...interleave([ranked, stocks]), ...blocked];
  }
  const stocksOnly = query.filters.sources.length === 1 && query.filters.sources[0] === "stocks";
  open.sort((a, b) => {
    if (stocksOnly && query.sort === "interleaved-discovery") return bySymbol(a, b);
    if (query.sort === "name")
      return compare(a.metadata.name.toLowerCase(), b.metadata.name.toLowerCase()) || compare(identity(a), identity(b));
    if (query.sort === "newest") {
      const first = registrationPositions?.get(a.identity.address.toLowerCase());
      const second = registrationPositions?.get(b.identity.address.toLowerCase());
      if (first && second)
        return (
          second.blockNumber - first.blockNumber ||
          second.transactionIndex - first.transactionIndex ||
          second.logIndex - first.logIndex ||
          compare(identity(a), identity(b))
        );
      const left = a.metadata.createdAtMs,
        right = b.metadata.createdAtMs;
      const time = (right.kind === "some" ? right.value : -1) - (left.kind === "some" ? left.value : -1);
      if (time) return time;
      // Keep a single block's ordered launches together when a provider reports the same time.
      if (first || second) return first ? -1 : 1;
    }
    return compare(identity(a), identity(b));
  });
  if (query.sort !== "interleaved-discovery") return [...open, ...blocked];
  const sources: AssetSource[] = ["fusion", "clanker", "stocks"];
  const queues = sources
    .filter((source) => query.filters.sources.includes(source))
    .map((source) => {
      const queue = open.filter((row) => row.provenance.includes(source));
      if (source !== "clanker" || !registrationPositions) return queue;
      const positions = registrationPositions;
      return queue.sort((a, b) => {
        const first = positions.get(a.identity.address.toLowerCase());
        const second = positions.get(b.identity.address.toLowerCase());
        if (!first || !second) return Number(!!second) - Number(!!first);
        return (
          second.blockNumber - first.blockNumber ||
          second.transactionIndex - first.transactionIndex ||
          second.logIndex - first.logIndex ||
          compare(identity(a), identity(b))
        );
      });
    });
  return [...interleave(queues), ...blocked];
}

function interleave(queues: AssetRow[][]): AssetRow[] {
  const result: AssetRow[] = [],
    seen = new Set<string>();
  const offsets = queues.map(() => 0);
  while (true) {
    let advanced = false;
    queues.forEach((queue, index) => {
      let offset = offsets[index] ?? 0;
      while (offset < queue.length) {
        const row = queue[offset++];
        if (row && !seen.has(identity(row))) {
          seen.add(identity(row));
          result.push(row);
          advanced = true;
          break;
        }
      }
      offsets[index] = offset;
    });
    if (!advanced) return result;
  }
}
export function failure(body: AssetLoadError): Exclude<AssetLoadHttpResponse, { status: 200 }> {
  switch (body.code) {
    case "INVALID_QUERY":
    case "UNSUPPORTED_DEPLOYMENT":
    case "UNSUPPORTED_SORT":
      return { status: 400, body };
    case "STALE_CURSOR":
      return { status: 409, body };
    case "ASSETS_UNAVAILABLE":
      return { status: 503, body };
  }
}
export interface AssetView {
  query: AssetLoadQuery;
  execution: ExecutionContext;
  rows: AssetRow[];
  sources: AssetLoadResponse["sources"];
  dataRevision: string;
  eligibilityRevision?: string;
}
export function invalidData(sources: AssetView["sources"]): AssetLoadError {
  return {
    code: "ASSETS_UNAVAILABLE",
    sources: sources.map((source) => ({ ...source, status: "unavailable", reason: some("invalid-data") })),
  };
}

/** Read an already admitted collection before filtering, ranking and counting. */
export async function readAssetView(
  read: CollectionRead,
  query: AssetLoadQuery,
): Promise<Result<AssetView, AssetLoadError>> {
  const trending = query.sort === "provider-trending";
  if (trending && !isTrendingPickerQuery(query)) return err({ code: "UNSUPPORTED_SORT" });
  const collection = await read({
    scope: query.scope,
    sources: query.filters.sources,
    ...(trending && { includeTrending: true }),
  });
  if (collection.kind === "error") return collection;
  const data = collection.value;
  const { execution, clankerRanking, dataRevision, eligibilityRevision } = data;
  const sources = query.filters.sources.map(
    (source) =>
      data.sources.find((health) => health.source === source) ?? unavailableSource(source, "integration-missing"),
  );
  if (sources.every((s) => s.status === "unavailable")) return err({ code: "ASSETS_UNAVAILABLE", sources });
  if (
    trending &&
    clankerRanking === undefined &&
    sources.some((s) => s.source === "clanker" && s.status !== "unavailable")
  )
    return err({ code: "UNSUPPORTED_SORT" });
  const rows = orderedRows(data, query);
  if (
    new Set(rows.map(identity)).size !== rows.length ||
    rows.some(
      (row) =>
        !isDeepStrictEqual(row.execution, execution) ||
        row.identity.chainId !== query.scope.chainId ||
        row.capabilities.deploymentId !== query.scope.deploymentId,
    )
  )
    return err(invalidData(sources));
  return ok({ query, execution, dataRevision, rows, sources, eligibilityRevision });
}

/** Re-read using the caller's current verified context, never a saved request or aborted signal. */
export async function stillEligible(
  snapshot: Pick<Snapshot, "eligibilityRevision" | "response">,
  read: CollectionRead,
): Promise<boolean> {
  if (snapshot.eligibilityRevision === undefined) return true;
  const { scope, filters } = snapshot.response.query;
  const current = await read({ scope, sources: filters.sources, eligibilityOnly: true });
  return current.kind === "ok" && current.value.eligibilityRevision === snapshot.eligibilityRevision;
}

export function snapshotHeader(view: AssetView, createdAtMs: number): Snapshot["response"] {
  const { rows, query, dataRevision, sources } = view;
  return {
    version: 1,
    query,
    snapshotId: randomUUID(),
    dataRevision,
    createdAtMs,
    expiresAtMs: createdAtMs + SNAPSHOT_TTL_MS,
    policy: { pageSize: ASSET_PAGE_SIZE, bufferPages: ASSET_BUFFER_PAGES },
    total: sources.every((source) => source.enumeration === "complete" && source.status !== "unavailable")
      ? some(rows.length)
      : none(),
    capabilities: {
      supportedSorts: query.sort === "provider-trending" ? ["provider-trending"] : [...sorts],
      vaultColumns: query.view === "discover",
    },
    sources: structuredClone(sources),
  };
}

function createSnapshot(view: AssetView, createdAtMs: number): Snapshot {
  return {
    eligibilityRevision: view.eligibilityRevision,
    rows: structuredClone(view.rows),
    cursors: Array.from({ length: Math.max(1, Math.ceil(view.rows.length / ASSET_PAGE_SIZE)) }, () => randomUUID()),
    response: snapshotHeader(view, createdAtMs),
  };
}
/** Snapshot membership and observations are immutable; cursors are server-owned random capabilities. */
export function createAssetLoadService(
  read: CollectionRead,
  now: () => number = Date.now,
  snapshots = new Map<string, Snapshot>(),
) {
  const pageResponse = (snapshot: Snapshot, start: number, count: number): AssetLoadHttpResponse => {
    const end = Math.min(snapshot.cursors.length, start + count);
    const pages = snapshot.cursors.slice(start, end).map((cursor, offset) => ({
      index: start + offset,
      cursor,
      rows: snapshot.rows.slice((start + offset) * ASSET_PAGE_SIZE, (start + offset + 1) * ASSET_PAGE_SIZE),
    }));
    const next = snapshot.cursors[end];
    const body = { ...snapshot.response, pages, nextCursor: next ? some(next) : none<string>(), exhausted: !next };
    return { status: 200, body: structuredClone(body) };
  };
  return async (input: unknown): Promise<AssetLoadHttpResponse> => {
    const decoded = decodeAssetLoadRequest(input);
    if (decoded.kind === "error") return failure({ code: "INVALID_QUERY" });
    for (const [id, snapshot] of snapshots) if (snapshot.response.expiresAtMs <= now()) snapshots.delete(id);
    const request = decoded.value;
    if (request.kind === "continue") {
      const snapshot = snapshots.get(request.snapshotId);
      const index = snapshot?.cursors.indexOf(request.cursor) ?? -1;
      return snapshot &&
        index >= 0 &&
        (await stillEligible(snapshot, read)) &&
        snapshots.get(request.snapshotId) === snapshot &&
        snapshot.response.expiresAtMs > now()
        ? pageResponse(snapshot, index, 1)
        : failure({ code: "STALE_CURSOR" });
    }
    const view = await readAssetView(read, request.query);
    if (view.kind === "error") return failure(view.error);
    const snapshot = createSnapshot(view.value, now());
    const { snapshotId, sources } = snapshot.response;
    const invalid = () => failure(invalidData(sources));
    // Validate every stored page, including pages beyond the initial buffer.
    for (let index = 0; index < snapshot.cursors.length; index++) {
      const response = pageResponse(snapshot, index, 1);
      if (response.status !== 200 || decodeAssetLoadResponse(response.body).kind === "error") return invalid();
    }
    setBounded(snapshots, snapshotId, snapshot, SNAPSHOT_LIMIT);
    return pageResponse(snapshot, 0, ASSET_BUFFER_PAGES);
  };
}
export type AssetLoadService = ReturnType<typeof createAssetLoadService>;
