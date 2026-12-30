import { getAddress, isAddress } from "ethers/address";
import { ZeroAddress } from "ethers/constants";
import { z } from "zod";
import { addressSchema, err, ok, type Result } from "@fusion/catalog-contracts";
import listed from "./cstockListing.json";
import pins from "./cstockPools.json";
import { cStockManifestSchema, issuedAtSnapshot } from "./cstockManifest";
import { BASE_CHAIN_ID, BASE_STOCKS_PAGE } from "../config/constants";

const address = addressSchema.refine((a) => isAddress(a) && a !== ZeroAddress).transform((a) => getAddress(a));
const symbol = z.string().min(1).max(64);
const distinct = (values: string[]) => new Set(values).size === values.length;

/** Base's own list decides which issuer contracts we show. */
export const stockListingSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    chainId: z.literal(BASE_CHAIN_ID),
    source: z.literal(BASE_STOCKS_PAGE),
    fetchedAt: z.iso.datetime(),
    stocks: z.array(z.strictObject({ symbol, address })).min(1).max(1000),
  })
  .refine(({ stocks }) => distinct(stocks.map((s) => s.address)) && distinct(stocks.map((s) => s.symbol)));
export type StockListing = z.infer<typeof stockListingSchema>;

/** Reviewed Aerodrome markets. A listed stock without one is shown, but cannot be bought. */
export const stockPoolsSchema = z
  .strictObject({
    chainId: z.literal(BASE_CHAIN_ID),
    factory: z.literal("0x9CB220581b91b0C83223012FE69688b92aD07a76"),
    usdc: z.literal("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    tickSpacing: z.literal(10),
    pools: z.array(z.strictObject({ symbol, address, pool: address })).min(1),
  })
  .refine(
    ({ pools, usdc }) =>
      pools.every((p) => p.address !== p.pool && p.address !== usdc && p.pool !== usdc) &&
      distinct(pools.map((p) => p.address)) &&
      distinct(pools.map((p) => p.pool)) &&
      distinct(pools.map((p) => p.symbol)),
  );
export type StockPools = z.infer<typeof stockPoolsSchema>;

type Manifest = z.infer<typeof cStockManifestSchema>;
const invalid = err({ code: "INCONSISTENT_CATALOG" as const });

/** Join the listing, the issuer directory and the reviewed pools by contract. The issuer directory can
 * neither expand the list nor retarget a pool, and any disagreement rejects the whole snapshot. */
export function selectCStocks(
  input: unknown,
  listing: unknown = listed,
  markets: unknown = pins,
): Result<Manifest, { code: "INCONSISTENT_CATALOG" }> {
  const directory = cStockManifestSchema.safeParse(input);
  const official = stockListingSchema.safeParse(listing);
  const config = stockPoolsSchema.safeParse(markets);
  if (!directory.success || !official.success || !config.success) return invalid;
  const byAddress = new Map(directory.data.tokens.map((t) => [t.address, t]));
  const tokens: Manifest["tokens"] = [];
  for (const entry of official.data.stocks) {
    const stock = byAddress.get(entry.address);
    if (!stock || stock.symbol !== entry.symbol || stock.decimals !== 8 || !issuedAtSnapshot(stock)) return invalid;
    tokens.push(stock);
  }
  const symbols = new Map(tokens.map((t) => [t.address, t.symbol]));
  if (config.data.pools.some((market) => symbols.get(market.address) !== market.symbol)) return invalid;
  return ok({ ...directory.data, tokens, count: tokens.length, issuedCount: tokens.length });
}
