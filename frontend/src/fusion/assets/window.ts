import {
  ASSET_PAGE_SIZE,
  none,
  some,
  type AssetLoadPage,
  type AssetRow,
  type AssetSnapshotV2,
  type Option,
} from "@fusion/catalog-contracts";
import { assetQueryKey } from "./client";

const RETAINED_ROWS = 1_000;
const CURSOR_LIMIT = 256;
export type AssetAnchor = { address: string; offsetPx: number };
export type AssetMetadata = Omit<AssetSnapshotV2, "pages">;
const address = (row: AssetRow) => row.identity.address.toLowerCase();

export function anchorCandidates(pages: AssetLoadPage[], anchor: Option<AssetAnchor>): string[] {
  if (anchor.kind === "none") return [];
  const ids = pages.flatMap((page) => page.rows.map(address));
  const at = ids.indexOf(anchor.value.address);
  if (at < 0) return [anchor.value.address];
  // Reserve room for both directions when the next range disappears entirely.
  const ahead = ids.slice(at + 1, at + ASSET_PAGE_SIZE / 2 + 1);
  const behind = ids.slice(0, at).reverse();
  return [ids[at], ...ahead, ...behind, ...ids.slice(at + 1 + ahead.length)].slice(0, ASSET_PAGE_SIZE);
}

export function restoredAnchor(
  page: AssetLoadPage,
  candidates: string[],
  old: Option<AssetAnchor>,
): Option<AssetAnchor> {
  const matches = new Set(page.rows.map(address));
  const preferred = candidates.find((key) => matches.has(key));
  const first = page.rows[0];
  if (!first) return none();
  return some({
    address: preferred ?? address(first),
    offsetPx: preferred && old.kind === "some" ? old.value.offsetPx : 0,
  });
}

/** The server validates contiguous pages within a reply. Here check the join to the retained range. */
export function fitsWindow({
  previous,
  received,
  pages,
  cursors,
  index,
  ticker,
}: {
  previous: AssetMetadata;
  received: AssetSnapshotV2;
  pages: AssetLoadPage[];
  cursors: ReadonlyMap<number, string>;
  index: number;
  ticker: AssetRow[];
}): boolean {
  if (
    received.snapshotId !== previous.snapshotId ||
    received.dataRevision !== previous.dataRevision ||
    received.orderRevision !== previous.orderRevision ||
    received.expiresAtMs !== previous.expiresAtMs ||
    JSON.stringify(received.execution) !== JSON.stringify(previous.execution) ||
    assetQueryKey(received.query) !== assetQueryKey(previous.query) ||
    received.pages[0]?.index !== index
  )
    return false;
  const seen = new Set(pages.flatMap((page) => page.rows.map(address)));
  if (index > 0) for (const row of ticker) seen.add(address(row));
  else if (ticker.some((row, i) => received.pages[0].rows[i]?.identity.address.toLowerCase() !== address(row)))
    return false;
  for (const page of received.pages) {
    if (pages.some((current) => current.index === page.index) || page.rows.some((row) => seen.has(address(row))))
      return false;
  }
  const end = index + received.pages.length;
  if (received.nextCursor.kind === "none" && cursors.has(end)) return false;
  const incoming: [number, string][] = received.pages.map((page) => [page.index, page.cursor]);
  if (received.previousCursor.kind === "some") incoming.push([index - 1, received.previousCursor.value]);
  if (received.nextCursor.kind === "some") incoming.push([end, received.nextCursor.value]);
  const positions = new Map([...cursors].map(([position, cursor]) => [cursor, position]));
  for (const [position, cursor] of incoming) {
    if (
      (cursors.has(position) && cursors.get(position) !== cursor) ||
      (positions.has(cursor) && positions.get(cursor) !== position)
    )
      return false;
    positions.set(cursor, position);
  }
  return true;
}

export function mergeWindow(
  pages: AssetLoadPage[],
  snapshot: AssetSnapshotV2,
  cursors: Map<number, string>,
  visible: number,
): AssetLoadPage[] {
  const first = snapshot.pages[0].index;
  if (snapshot.previousCursor.kind === "some") cursors.set(first - 1, snapshot.previousCursor.value);
  for (const page of snapshot.pages) cursors.set(page.index, page.cursor);
  if (snapshot.nextCursor.kind === "some") cursors.set(first + snapshot.pages.length, snapshot.nextCursor.value);
  if (cursors.size > CURSOR_LIMIT) {
    const farthest = [...cursors.keys()].sort((a, b) => Math.abs(b - visible) - Math.abs(a - visible));
    for (const index of farthest.slice(0, cursors.size - CURSOR_LIMIT)) cursors.delete(index);
  }
  const loaded = [...pages, ...snapshot.pages].sort((a, b) => a.index - b.index);
  while (loaded.length > RETAINED_ROWS / ASSET_PAGE_SIZE) {
    if (visible - loaded[0].index >= loaded[loaded.length - 1].index - visible) loaded.shift();
    else loaded.pop();
  }
  return loaded;
}

/** Preserve membership, issuance identity, ordering and reviewed capabilities until explicit replacement. */
export function overlayMetrics(rows: AssetRow[], updates: AssetRow[]): AssetRow[] {
  const byAddress = new Map(updates.map((row) => [address(row), row]));
  return rows.map((row) => {
    const next = byAddress.get(address(row));
    if (!next || row.classification !== next.classification) return row;
    const { valuation, returns, holders, supplyValue, volume24h } = next;
    const extension =
      row.extension.kind === "fusion" && next.extension.kind === "fusion"
        ? { ...row.extension, backing: next.extension.backing, backingChange7d: next.extension.backingChange7d }
        : row.extension;
    const previousCreator = row.metadata.creator,
      creator = next.metadata.creator;
    const sameCreator =
      previousCreator.kind === "some" &&
      creator.kind === "some" &&
      previousCreator.value.address.toLowerCase() === creator.value.address.toLowerCase() &&
      previousCreator.value.role === creator.value.role;
    const metadata =
      sameCreator && row.metadata.image.kind === "none" && next.metadata.image.kind === "some"
        ? { ...row.metadata, image: next.metadata.image }
        : row.metadata;
    return { ...row, metadata, valuation, returns, holders, supplyValue, volume24h, extension };
  });
}
