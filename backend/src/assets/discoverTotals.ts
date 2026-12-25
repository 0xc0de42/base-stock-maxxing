import {
  DISCOVER_TOP_MARKETS,
  none,
  some,
  type AssetRow,
  type DiscoverTotals,
  type Option,
} from "@fusion/catalog-contracts";

/** Decimal strings are summed as integers at one fixed scale. Digits past it are below any displayed amount. */
const SCALE = 18;

function parse(amount: string): bigint {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole + fraction.slice(0, SCALE).padEnd(SCALE, "0"));
}
function format(value: bigint): string {
  const digits = value.toString().padStart(SCALE + 1, "0");
  const fraction = digits.slice(-SCALE).replace(/0+$/, "");
  return digits.slice(0, -SCALE) + (fraction ? "." + fraction : "");
}

/** USDC value a portfolio holds itself. Shares of other portfolios are excluded: their own rows count that value. */
function directBacking(row: AssetRow): Option<{ amount: bigint; stale: boolean }> {
  if (row.extension.kind !== "fusion") return none();
  const { backing, basket } = row.extension;
  if (
    (backing.status !== "available" && backing.status !== "stale") ||
    backing.value.coverage !== "complete" ||
    backing.value.currency !== "USDC"
  )
    return none();
  let amount = parse(backing.value.amount);
  for (const holding of basket?.holdings ?? []) {
    if (holding.kind !== "child") continue;
    if (holding.valueUsdc.kind === "none") return none();
    amount -= parse(holding.valueUsdc.value);
  }
  // Holdings are rounded separately, so a portfolio made only of other portfolios can end just below zero.
  return some({ amount: amount > 0n ? amount : 0n, stale: backing.status === "stale" });
}

/** Settled USDC volume. Buying a portfolio also buys the portfolios inside it; only the outer trade counts. */
function directVolume(row: AssetRow): Option<bigint> {
  const history = row.extension.kind === "fusion" ? row.extension.history : undefined;
  if (history?.volume24h.kind === "some") return some(parse(history.volume24h.value.directUsdc));
  const volume = row.volume24h;
  return (volume.status === "available" || volume.status === "stale") && volume.value.currency === "USDC"
    ? some(parse(volume.value.amount))
    : none();
}

/** Totals over every registered portfolio. `enumerated` says whether the registry read found all of them. */
export function discoverTotals(rows: readonly AssetRow[], enumerated: boolean): DiscoverTotals {
  const markets: Array<{ address: string; symbol: string; amount: bigint }> = [];
  let backing = 0n,
    stale = false,
    volume = 0n,
    traded = 0;
  for (const row of rows) {
    const held = directBacking(row),
      settled = directVolume(row);
    if (held.kind === "some") {
      backing += held.value.amount;
      stale ||= held.value.stale;
      markets.push({ address: row.identity.address, symbol: row.metadata.symbol, amount: held.value.amount });
    }
    if (settled.kind === "some") {
      volume += settled.value;
      traded++;
    }
  }
  markets.sort((a, b) =>
    a.amount === b.amount
      ? a.address.toLowerCase().localeCompare(b.address.toLowerCase())
      : a.amount < b.amount
        ? 1
        : -1,
  );
  const top = markets.slice(0, DISCOVER_TOP_MARKETS);
  // Nothing counted out of some portfolios is unknown, not zero.
  const known = (counted: number) => counted > 0 || (rows.length === 0 && enumerated);
  return {
    currency: "USDC",
    backing: known(markets.length)
      ? some({ amount: format(backing), complete: enumerated && markets.length === rows.length, stale })
      : none(),
    volume24h: known(traded)
      ? some({ amount: format(volume), complete: enumerated && traded === rows.length })
      : none(),
    top: top.map(({ address, symbol, amount }) => ({ address, symbol, backing: format(amount) })),
    more: markets.length - top.length,
  };
}
