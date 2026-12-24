import { err, ok, type Result } from "@fusion/catalog-contracts";
import { BASE_STOCKS_PAGE } from "../../backend/src/config/constants";
import { stockListingSchema, type StockListing } from "../../backend/src/catalog/cstockPools";

const MAX_PAGE_BYTES = 4_000_000;
type Failure = { code: "LISTING_UNAVAILABLE" | "INVALID_LISTING" };

/** Base publishes its list only as a page. Read the rows embedded in it, and reject the page unless every row agrees. */
export function parseStockListing(html: string, fetchedAt: string): Result<StockListing, Failure> {
  const row = /"slug":"[^"]+","ticker":"([^"]+)","name":"[^"]*","address":"(0x[0-9a-fA-F]{40})"/g;
  const stocks = new Map<string, { symbol: string; address: string }>();
  for (const [, symbol, address] of html.replaceAll('\\"', '"').matchAll(row)) {
    const key = address.toLowerCase(), previous = stocks.get(key);
    if (previous && previous.symbol !== symbol) return err({ code: "INVALID_LISTING" });
    stocks.set(key, { symbol, address });
  }
  const parsed = stockListingSchema.safeParse({ schemaVersion: 1, chainId: 8453, source: BASE_STOCKS_PAGE, fetchedAt,
    stocks: [...stocks.values()].sort((a, b) => a.symbol.localeCompare(b.symbol, "en")) });
  return parsed.success ? ok(parsed.data) : err({ code: "INVALID_LISTING" });
}

export async function fetchStockListing(fetcher: typeof fetch = fetch): Promise<Result<StockListing, Failure>> {
  try {
    const response = await fetcher(BASE_STOCKS_PAGE, { headers: { accept: "text/html" }, credentials: "omit",
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return err({ code: "LISTING_UNAVAILABLE" });
    const html = await response.text();
    return html.length > MAX_PAGE_BYTES ? err({ code: "INVALID_LISTING" }) : parseStockListing(html, new Date().toISOString());
  } catch {
    return err({ code: "LISTING_UNAVAILABLE" });
  }
}
