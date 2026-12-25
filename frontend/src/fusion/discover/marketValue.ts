import { assertNever, none, some, type Option } from "@fusion/catalog-contracts";
import { marketMark, type H0Row } from "../live/h0";
import type { LiveMarket, LiveSnapshot } from "../live/types";

/** What a market row's per-token column shows. Deposit portfolios are valued at NAV per share
 * (backing ÷ outstanding shares) and always carry that label; only native markets show a trading
 * price, unlabelled as before. A NAV is never presented as a spot price. */
export interface PerTokenValue {
  text: string;
  nav: Option<{ labelKey: "discover.navShare"; titleKey: "discover.navTitle" }>;
}

export function perTokenValue(row: H0Row, formatPrice: (value: number) => string): PerTokenValue {
  switch (row.metrics.basis) {
    case "deposit-nav":
      return {
        text: row.metrics.navPerShare,
        nav: some({ labelKey: "discover.navShare", titleKey: "discover.navTitle" }),
      };
    case "native-spot":
      return { text: row.spot ?? (row.price === null ? "—" : formatPrice(row.price)), nav: none() };
    default:
      return assertNever(row.metrics);
  }
}

/** An on-chain amount in the quote token's smallest unit. */
export interface QuoteAmount {
  raw: bigint;
  decimals: number;
}

/** Exact order of two raw quote amounts, scaled to common decimals first. */
export function compareQuoteAmounts(a: QuoteAmount, b: QuoteAmount): number {
  const decimals = Math.max(a.decimals, b.decimals);
  const left = a.raw * 10n ** BigInt(decimals - a.decimals);
  const right = b.raw * 10n ** BigInt(decimals - b.decimals);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Sort key of the per-token column. A NAV keeps its raw quote amount and a native market keeps
 * its existing price number, so neither is read back from formatted text. */
export type PerTokenSortKey = { basis: "deposit-nav"; nav: QuoteAmount } | { basis: "native-spot"; price: number };

export function perTokenSortKey(row: H0Row): Option<PerTokenSortKey> {
  switch (row.metrics.basis) {
    case "deposit-nav": {
      const nav = row.metrics.navPerShareQuote;
      if (nav.kind === "none") return none();
      return some({ basis: "deposit-nav", nav: { raw: nav.value, decimals: row.metrics.quote.decimals } });
    }
    case "native-spot":
      return row.price === null ? none() : some({ basis: "native-spot", price: row.price });
    default:
      return assertNever(row.metrics);
  }
}

/** Two NAVs compare exactly and two native prices compare as numbers. A NAV against a native price
 * has no exact common form, so both are approximated as whole quote tokens. */
export function comparePerToken(a: PerTokenSortKey, b: PerTokenSortKey): number {
  if (a.basis === "deposit-nav" && b.basis === "deposit-nav") return compareQuoteAmounts(a.nav, b.nav);
  if (a.basis === "native-spot" && b.basis === "native-spot") return a.price - b.price;
  return approximateQuoteTokens(a) - approximateQuoteTokens(b);
}

/** Floating-point value in whole quote tokens. Used only to order a NAV against a native price. */
function approximateQuoteTokens(key: PerTokenSortKey): number {
  switch (key.basis) {
    case "deposit-nav":
      return Number(key.nav.raw) / 10 ** key.nav.decimals;
    case "native-spot":
      return key.price;
    default:
      return assertNever(key);
  }
}

/** Vault backing text: deposit portfolios read it from their NAV metrics, native markets from the row. */
export function backingText(row: H0Row): string | undefined {
  switch (row.metrics.basis) {
    case "deposit-nav":
      return row.metrics.backing;
    case "native-spot":
      return row.backing;
    default:
      return assertNever(row.metrics);
  }
}

/** Sort key of the vault column in raw quote units, read from the same source as `backingText`. */
export function backingSortAmount(row: H0Row, snapshot: LiveSnapshot | undefined): Option<QuoteAmount> {
  switch (row.metrics.basis) {
    case "deposit-nav": {
      const backing = row.metrics.backingQuote;
      if (backing.kind === "none") return none();
      return some({ raw: backing.value, decimals: row.metrics.quote.decimals });
    }
    case "native-spot":
      return snapshot && row.market ? markBacking(snapshot, row.market) : none();
    default:
      return assertNever(row.metrics);
  }
}

function markBacking(snapshot: LiveSnapshot, market: LiveMarket): Option<QuoteAmount> {
  const raw = marketMark(snapshot, market)?.backingQuote;
  return raw === undefined ? none() : some({ raw, decimals: snapshot.quote.decimals });
}

export type PerTokenHeadingKey = "discover.col.price" | "discover.col.nav" | "discover.col.priceNav";

/** Column heading key for the per-token column. It names every basis the listed rows use, and each
 * NAV cell keeps its own label. */
export function perTokenHeading(rows: readonly H0Row[]): PerTokenHeadingKey {
  const hasNav = rows.some((row) => row.metrics.basis === "deposit-nav");
  const hasPrice = rows.some((row) => row.metrics.basis === "native-spot");
  if (hasNav && hasPrice) return "discover.col.priceNav";
  if (hasNav) return "discover.col.nav";
  return "discover.col.price";
}
