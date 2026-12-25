import { assertNever, none, some, type Option } from "@fusion/catalog-contracts";
import type { H0Row } from "../live/h0";
import type { LiveSnapshot } from "../live/types";
import { backingSortAmount, comparePerToken, compareQuoteAmounts, perTokenSortKey } from "./marketValue";

export type MarketColumn = "market" | "price" | "change" | "mcap" | "vault" | "growth" | "volume" | "holders";

export interface MarketSort {
  key: MarketColumn;
  dir: "asc" | "desc";
}

interface SortEntry<T> {
  row: H0Row;
  feedIndex: number;
  value: Option<T>;
}

const optionalNumber = (value: number | null | undefined): Option<number> => (value == null ? none() : some(value));
const compareNumbers = (a: number, b: number) => a - b;
const compareText = (a: string, b: string) => a.localeCompare(b);

/** Rows ordered by one column. Missing values stay last in both directions and ties keep the feed order. */
export function sortMarketRows(rows: readonly H0Row[], sort: MarketSort, snapshot: LiveSnapshot | undefined): H0Row[] {
  switch (sort.key) {
    case "market":
      return orderBy(rows, sort.dir, (row) => some(row.index.symbol.toLowerCase()), compareText);
    case "price":
      return orderBy(rows, sort.dir, perTokenSortKey, comparePerToken);
    case "change":
      return orderBy(rows, sort.dir, (row) => optionalNumber(row.index.change), compareNumbers);
    case "mcap":
      return orderBy(rows, sort.dir, (row) => optionalNumber(row.mcap), compareNumbers);
    case "vault":
      return orderBy(rows, sort.dir, (row) => backingSortAmount(row, snapshot), compareQuoteAmounts);
    case "growth":
      return orderBy(rows, sort.dir, (row) => optionalNumber(row.index.vaultGrowth), compareNumbers);
    case "volume":
      return orderBy(rows, sort.dir, (row) => optionalNumber(row.volume), compareNumbers);
    case "holders":
      // A zero holder count renders as "—", so it sorts with the missing values.
      return orderBy(rows, sort.dir, (row) => (row.index.holders ? some(row.index.holders) : none()), compareNumbers);
    default:
      return assertNever(sort.key);
  }
}

function orderBy<T>(
  rows: readonly H0Row[],
  dir: MarketSort["dir"],
  read: (row: H0Row) => Option<T>,
  compare: (a: T, b: T) => number,
): H0Row[] {
  const entries = rows.map((row, feedIndex): SortEntry<T> => ({ row, feedIndex, value: read(row) }));
  entries.sort((a, b) => compareEntries(a, b, dir, compare));
  return entries.map((entry) => entry.row);
}

function compareEntries<T>(
  a: SortEntry<T>,
  b: SortEntry<T>,
  dir: MarketSort["dir"],
  compare: (a: T, b: T) => number,
): number {
  if (a.value.kind === "none" && b.value.kind === "none") return a.feedIndex - b.feedIndex;
  if (a.value.kind === "none") return 1;
  if (b.value.kind === "none") return -1;
  const diff = compare(a.value.value, b.value.value);
  if (diff === 0) return a.feedIndex - b.feedIndex;
  return dir === "asc" ? diff : -diff;
}
