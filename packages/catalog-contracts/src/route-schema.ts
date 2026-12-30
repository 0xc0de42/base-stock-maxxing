import { z } from "zod";
import { addressSchema } from "./primitives.js";
import { hasValidNativeCurrencies, nativeCurrency } from "./native-route.js";

const address = addressSchema.toLowerCase().pipe(z.custom<`0x${string}`>(
  (value) => typeof value === "string" && value.startsWith("0x"),
));
const contract = address.refine((value) => value !== nativeCurrency);
export const key = z.strictObject({
  currency0: address,
  currency1: contract,
  fee: z.int().nonnegative().max(0xffffff),
  tickSpacing: z.int().min(1).max(0x7fffff),
  hooks: address,
}).refine((pool) => pool.currency0 < pool.currency1, "Unsorted V4 currencies");

export const v4Path = z.strictObject({
  kind: z.literal("v4"),
  pools: z.array(key).min(1).max(2).refine((pools) => hasValidNativeCurrencies(pools), "Invalid ETH route"),
});
