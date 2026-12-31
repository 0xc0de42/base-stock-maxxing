import { z } from "zod";
import { addressSchema } from "./primitives.js";

const label = (limit: number) => z.string().trim().min(1).max(limit).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const trendingToken = z.strictObject({
  address: addressSchema.toLowerCase().refine(address => !/^0x0+$/.test(address)),
  name: label(256),
  symbol: label(64),
});
export const trendingTokens = z.array(trendingToken).min(1).max(100)
  .refine(rows => new Set(rows.map(row => row.address)).size === rows.length);
export type TrendingToken = z.infer<typeof trendingToken>;
