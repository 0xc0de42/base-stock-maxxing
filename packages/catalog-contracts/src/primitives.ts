import { z } from "zod";

export const optionSchema = <T extends z.ZodType>(value: T) => z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("some"), value }),
  z.strictObject({ kind: z.literal("none") }),
]);
export const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const hashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
export const uint256Schema = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
  .refine(value => /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) <= (1n << 256n) - 1n, "Exceeds uint256");
export const timestampSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const chainIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const assetIdentitySchema = z.strictObject({ chainId: chainIdSchema, address: addressSchema });
export const blockSchema = z.strictObject({ number: uint256Schema, hash: hashSchema });
export const executionContextSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("source-chain") }),
  z.strictObject({ kind: z.literal("fork"), chainId: chainIdSchema,
    instanceId: z.string().min(1).max(128), sourceChainId: chainIdSchema, forkBlock: blockSchema }),
]);
export const rawAmountSchema = z.strictObject({ raw: uint256Schema, decimals: z.number().int().min(0).max(255),
  currency: assetIdentitySchema });
export const sourceSchema = z.enum(["clanker", "bankr", "stocks"]);
export const observationContextSchema = z.strictObject({
  source: sourceSchema,
  measuredAtMs: optionSchema(timestampSchema),
  fetchedAtMs: timestampSchema,
  block: optionSchema(blockSchema),
});
export const intervalSchema = z.strictObject({ startMs: timestampSchema, endMs: timestampSchema,
  coverage: z.enum(["complete", "partial", "unknown"]) })
  .refine(value => value.endMs > value.startMs, "Interval must have positive duration");
export const observationSchema = <T extends z.ZodType>(value: T) => z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("available"), value, context: observationContextSchema }),
  z.strictObject({ status: z.literal("stale"), value, context: observationContextSchema,
    staleSinceMs: timestampSchema }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.enum(["not-reported", "provider-failed", "invalid-data"]) }),
  z.strictObject({ status: z.literal("inapplicable"), reason: z.literal("not-a-product-metric") }),
]);
export const usdValueSchema = z.strictObject({ amount: z.number().finite().nonnegative(), unit: z.literal("USD") });
export const windowedUsdSchema = z.strictObject({ amount: z.number().finite().nonnegative(), unit: z.literal("USD"), interval: intervalSchema });
export const windowedChangeSchema = z.strictObject({ amount: z.number().finite(), unit: z.literal("percentage-points"), interval: intervalSchema });

export type AssetIdentity = z.infer<typeof assetIdentitySchema>;
export type BlockReference = z.infer<typeof blockSchema>;
export type ExecutionContext = z.infer<typeof executionContextSchema>;
export type RawAmount = z.infer<typeof rawAmountSchema>;
export type CatalogSource = z.infer<typeof sourceSchema>;
export type ObservationContext = z.infer<typeof observationContextSchema>;
export type ObservationInterval = z.infer<typeof intervalSchema>;
