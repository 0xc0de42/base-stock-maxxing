import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ASSET_BOOTSTRAP_PAGES, ASSET_LOOKAHEAD_PAGES, ASSET_PAGE_SIZE, assetRowKey, decodeAssetRow, err, none, ok, some,
  type AssetLoadError, type AssetLoadQuery, type AssetRow, type AssetWireSnapshotV2, type ExecutionContext, type Result,
} from "@fusion/catalog-contracts";
import { createSnapshot, invalidData, SNAPSHOT_LIMIT, type AssetView, type Snapshot } from "./load";

interface Retained extends Snapshot {
  execution: ExecutionContext;
  orderRevision: string;
  revisions: Set<string>;
}

export function orderRevision(view: AssetView): string {
  const digest = createHash("sha256");
  for (const row of view.rows) digest.update(row.identity.address.toLowerCase());
  return digest.digest("hex");
}
export const stale = { code: "STALE_CURSOR" } as const;

/** Indexes and row observations never change after publication, including during revision checks. */
export function createSnapshotStore(now: () => number) {
  const retained = new Map<string, Retained>();
  function prune() {
    for (const [key, snapshot] of retained) if (snapshot.response.expiresAtMs <= now()) retained.delete(key);
  }
  function save(view: AssetView): Result<string, AssetLoadError> {
    prune();
    const order = orderRevision(view);
    // Share the same immutable revision across simultaneous visits without extending its expiry.
    for (const [id, previous] of retained) {
      if (previous.response.dataRevision === view.dataRevision && previous.orderRevision === order &&
          isDeepStrictEqual(previous.response.query, view.query) && isDeepStrictEqual(previous.execution, view.execution) &&
          previous.response.expiresAtMs - now() > 35_000) {
        retained.delete(id);
        retained.set(id, previous);
        return ok(id);
      }
    }
    if (view.rows.some(row => decodeAssetRow(row).kind === "error")) return err(invalidData(view.sources));
    const snapshot = createSnapshot(view, now());
    const oldest = retained.keys().next();
    if (retained.size >= SNAPSHOT_LIMIT && !oldest.done) retained.delete(oldest.value);
    retained.set(snapshot.response.snapshotId, { ...snapshot, execution: structuredClone(view.execution), orderRevision: order,
      revisions: new Set([view.dataRevision]) });
    return ok(snapshot.response.snapshotId);
  }
  function get(id: string, query: AssetLoadQuery) {
    const snapshot = retained.get(id);
    if (!snapshot || snapshot.response.expiresAtMs <= now() || !isDeepStrictEqual(query, snapshot.response.query)) return undefined;
    return snapshot;
  }
  return { get, save, prune };
}

/** One compact dictionary per reply. References are only shared across the same deployment, fork and revision. */
export function pages(snapshot: Retained, start: number, count: number, dictionary: Record<string, AssetRow>): AssetWireSnapshotV2 {
  const { response, execution, orderRevision, rows, cursors } = snapshot;
  const end = Math.min(cursors.length, start + count);
  const pages = cursors.slice(start, end).map((cursor, offset) => {
    const index = start + offset;
    const refs = rows.slice(index * ASSET_PAGE_SIZE, (index + 1) * ASSET_PAGE_SIZE).map(row => {
      const key = assetRowKey(response.query.scope, execution, response.dataRevision, row.identity.address);
      dictionary[key] = row;
      return key;
    });
    return { index, cursor, refs };
  });
  return { ...response, version: 2, execution, orderRevision, pages, exhausted: !cursors[end],
    policy: { pageSize: ASSET_PAGE_SIZE, bootstrapPages: ASSET_BOOTSTRAP_PAGES[response.query.view], lookaheadPages: ASSET_LOOKAHEAD_PAGES },
    nextCursor: cursors[end] ? some(cursors[end]) : none(), previousCursor: cursors[start - 1] ? some(cursors[start - 1]) : none() };
}

/** The client supplies the leading identity, surviving successors, then predecessors in preference order. */
export function anchorPage(rows: AssetRow[], anchors: string[]): number {
  const positions = new Map(rows.map((row, index) => [row.identity.address.toLowerCase(), index]));
  for (const address of anchors) {
    const index = positions.get(address.toLowerCase());
    if (index !== undefined) return Math.floor(index / ASSET_PAGE_SIZE);
  }
  return 0;
}
