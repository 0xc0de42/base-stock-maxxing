import { z } from "zod";
import { addressSchema, hashSchema } from "./primitives.js";

// Only identities cross this boundary. No path, signer or calldata can be supplied.
export const routeRequestSchema = z.strictObject({
  chainId: z.literal(31337),
  factory: addressSchema,
  executor: addressSchema,
  token: addressSchema,
});
export type RouteRequest = z.infer<typeof routeRequestSchema>;
export const routeStatusSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), block: z.number().int().nonnegative(), hash: hashSchema }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.enum([
    "INDEX_UNAVAILABLE", "REGISTRATION_DISABLED", "UNSUPPORTED_CURRENCY", "UNSUPPORTED_HOOK",
    "WRONG_DEPLOYMENT", "NOT_ON_FORK", "NO_LAUNCH", "UNSUPPORTED_POOL", "INSUFFICIENT_LIQUIDITY", "SALE_FAILED",
  ]) }),
  z.strictObject({ status: z.literal("retry"), submission: z.literal("not_attempted").optional(), reason: z.enum(["RPC_FAILURE", "BUSY", "INDEXING", "BLOCK_REPLACED"]) }),
]);
export type RouteStatus = z.infer<typeof routeStatusSchema>;
