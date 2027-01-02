import { z } from "zod";
import { decimalSchema, nonnegativeDecimalSchema } from "./asset.js";
import { assetImageSchema } from "./image.js";
import { addressSchema } from "./primitives.js";

const label = (limit: number) => z.string().trim().min(1).max(limit).regex(/^[^\p{Cc}\p{Cf}]+$/u);
// Market observations are optional and have no role in route eligibility.
export const clankerMarket = z.strictObject({
  image: assetImageSchema.refine(value => value.startsWith("https://")).optional(),
  admin: addressSchema.toLowerCase().refine(address => !/^0x0+$/.test(address)).optional(),
  priceUsd: nonnegativeDecimalSchema.optional(),
  marketCapUsd: nonnegativeDecimalSchema.optional(),
  volume24hUsd: nonnegativeDecimalSchema.optional(),
  change1h: decimalSchema.optional(),
  change24h: decimalSchema.optional(),
});
export const trendingToken = z.strictObject({
  address: addressSchema.toLowerCase().refine(address => !/^0x0+$/.test(address)),
  name: label(256),
  symbol: label(64),
  market: clankerMarket.optional(),
});
export const trendingTokens = z.array(trendingToken).min(1).max(100)
  .refine(rows => new Set(rows.map(row => row.address)).size === rows.length);
export type TrendingToken = z.infer<typeof trendingToken>;
