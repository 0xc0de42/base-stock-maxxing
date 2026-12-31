import { z } from "zod";
import { addressSchema, hashSchema } from "./primitives.js";

const contract = addressSchema.refine((value) => !/^0x0+$/.test(value));

// Only identities cross this boundary. No path, signer or calldata can be supplied.
export const routeRequestSchema = z.strictObject({
  chainId: z.literal(31337),
  factory: contract,
  executor: contract,
  token: contract,
});
export type RouteRequest = z.infer<typeof routeRequestSchema>;
// Both legacy hops validate a strict identity. The extra literal makes a read fail closed
// during a rolling update, even if the server handling the POST can still submit.
export const routeCheckSchema = routeRequestSchema.extend({ readOnly: z.literal(true) });
export type RouteCheck = z.infer<typeof routeCheckSchema>;
export const routeStatusSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), block: z.number().int().nonnegative(), hash: hashSchema }),
  z.strictObject({ status: z.literal("registration_required") }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.enum([
    "INDEX_UNAVAILABLE", "REGISTRATION_DISABLED", "UNSUPPORTED_CURRENCY", "UNSUPPORTED_HOOK",
    "WRONG_DEPLOYMENT", "NOT_ON_FORK", "NO_LAUNCH", "UNSUPPORTED_POOL", "INSUFFICIENT_LIQUIDITY", "SALE_FAILED",
  ]) }),
  z.strictObject({ status: z.literal("retry"), submission: z.literal("not_attempted").optional(), reason: z.enum(["RPC_FAILURE", "BUSY", "INDEXING", "BLOCK_REPLACED"]) }),
]);
export type RouteStatus = z.infer<typeof routeStatusSchema>;
