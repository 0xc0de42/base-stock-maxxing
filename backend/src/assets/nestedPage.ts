import { parseUnits } from "ethers/utils";
import {
  nestedCatalogResponseSchema,
  type AssetRow,
  type NestedCatalogRequest,
  type NestedCatalogResponse,
} from "@fusion/catalog-contracts";
import type { Admission } from "../../../packages/indexer/reader/review/child.js";
import type { FusionCollection } from "./fusion";
import { usdc } from "./spotBacking";

const unavailable = { status: 503, body: { code: "UNAVAILABLE" } };
const stale = { status: 409, body: { code: "STALE_CURSOR" } };
const key = (r: AssetRow) => r.identity.address.toLowerCase();
const basket = (r: AssetRow) => (r.extension.kind === "fusion" ? r.extension.basket : undefined);
export function tvl(r: AssetRow) {
  const mark = r.extension.kind === "fusion" && r.extension.backing;
  return mark && mark.status === "available" && mark.value.coverage === "complete"
    ? parseUnits(mark.value.amount, 18)
    : -1n;
}

export function catalogPage(
  request: NestedCatalogRequest,
  collection: FusionCollection,
  admissions: ReadonlyMap<string, Admission>,
  tokens: ReadonlySet<string>,
) {
  const { rows, execution, checkpoint, directBacking } = collection;
  if (!checkpoint || !directBacking) return unavailable;
  const block = { number: String(checkpoint.number), hash: checkpoint.hash };
  if (request.block && (block.hash !== request.block.hash || block.number !== request.block.number)) return stale;
  const byAddress = new Map(rows.map((r) => [key(r), r]));
  if (byAddress.size !== rows.length) return unavailable;
  let partial = collection.enumeration !== "complete";
  for (const row of rows) {
    const b = basket(row);
    if (!b || b.supply.kind === "none" || tvl(row) < 0n || admissions.get(key(row)) === "unknown") partial = true;
    if (b && (b.block.hash !== block.hash || b.block.number !== block.number)) return stale;
  }
  let legs = 0;
  const selected: NestedCatalogResponse["selected"] = request.selected.map((address) => {
    const id = address.toLowerCase(),
      row = byAddress.get(id);
    const info = row && basket(row);
    legs += info?.executionLegs ?? 1;
    return {
      address,
      reason: tokens.has(id)
        ? "eligible"
        : info?.composition === "nested"
          ? "nested"
          : (admissions.get(id) ?? "unknown"),
    };
  });
  if (legs > 20) for (const item of selected) if (item.reason === "eligible") item.reason = "capacity";
  const needle = request.search.trim().toLowerCase();
  const omitted = new Set(request.selected.map((a) => a.toLowerCase()));
  const filtered = rows.filter((row) => {
    const info = basket(row);
    if (request.composition !== "all" && request.composition !== info?.composition) return false;
    if (
      request.kind === "picker" &&
      (request.selected.length >= 10 ||
        omitted.has(key(row)) ||
        info?.composition !== "standard" ||
        legs + info.executionLegs > 20 ||
        admissions.get(key(row)) !== "eligible")
    )
      return false;
    return needle.startsWith("0x")
      ? key(row) === needle
      : [row.metadata.name, row.metadata.symbol].some((value) => value.toLowerCase().includes(needle));
  });
  filtered.sort((a, b) => {
    const diff = tvl(b) - tvl(a);
    return diff === 0n ? key(a).localeCompare(key(b)) : diff > 0n ? 1 : -1;
  });
  const page = nestedCatalogResponseSchema.safeParse({
    request,
    execution,
    block,
    selected,
    total: filtered.length,
    platformTvlUsdc: usdc(directBacking),
    platformVolume24hUsdc: collection.platformVolume24hUsdc,
    coverage: partial ? "partial" : "complete",
    rows: filtered.slice(request.offset, request.offset + request.limit),
  });
  return page.success ? { status: 200, body: page.data } : unavailable;
}
