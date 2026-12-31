import { z } from "zod";
import { key, v4Path } from "./route-schema.js";
import { isNativeAssetKey, nativeCurrency } from "./native-route.js";
import { fork, readiness } from "./fork-operations.js";
import { addressSchema, hashSchema, uint256Schema } from "./primitives.js";

// These are internal observation contracts. Database quantities are always
// exact decimal strings, including position IDs too large for json numbers.
const hex = z.custom<`0x${string}`>((value) => typeof value === "string" && value.startsWith("0x"));
const address = addressSchema.toLowerCase().pipe(hex);
const contract = address.refine((value) => !/^0x0+$/.test(value));
const hash = hashSchema
  .toLowerCase()
  .pipe(hex)
  .refine((value) => !/^0x0+$/.test(value));
const positive = uint256Schema.refine((value) => value !== "0");
const fee = z.int().nonnegative().max(0xffffff);
const pool = z.strictObject({
  address: contract,
  factory: contract,
  token0: contract,
  token1: contract,
  fee,
  tickSpacing: z.int(),
});
export type V3Pool = z.output<typeof pool>;
const pools = z.array(pool).min(1).max(2);
export const path = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("v3"), tokens: z.array(contract).min(2).max(3), fees: z.array(fee).min(1).max(2) }),
  v4Path,
]);
const registration = z.strictObject({
  eventId: hash,
  route: path,
  digest: hash,
  positionId: uint256Schema,
});
export const launchFacts = z.object({
  token: contract,
  issuer: contract,
  version: z.enum(["v0", "v1", "v2", "v3", "v3 presale", "v3.1", "v4", "v5"]),
  positionId: uint256Schema.nullable(),
  paired: address.nullable(),
  poolId: hash.nullable(),
  position: z.strictObject({ token0: contract, token1: contract, fee }).nullable(),
  registration: registration.nullable(),
});
export type LaunchFacts = z.output<typeof launchFacts>;
export const inputTask = launchFacts.extend({
  id: positive,
  revision: z.uuid(),
  attempt: positive,
  fork,
  blockNumber: z.int().positive(),
});
export const savedPath = z.object({
  route: path,
  digest: hash,
  poolRefs: z
    .array(z.union([contract, hash]))
    .min(1)
    .max(2),
  attestationPositionId: uint256Schema,
});
export const checkTask = inputTask.extend({ ...savedPath.shape, readiness: readiness.nullable() });
export type InputTask = z.output<typeof inputTask>;
export type CheckTask = z.output<typeof checkTask>;

const structural = ["NOT_ON_FORK", "UNSUPPORTED_POOL", "UNSUPPORTED_HOOK", "UNSUPPORTED_CURRENCY"] as const;
const unknown = z.strictObject({
  kind: z.literal("unknown"),
  reason: z.enum(["RPC_FAILURE", "INDEXING", "BLOCK_REPLACED"]),
});
export const inputResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("v3"),
    token: contract,
    positionId: uint256Schema,
    token0: contract,
    token1: contract,
    fee,
    pools,
  }),
  z.strictObject({
    kind: z.literal("v4"),
    token: contract,
    issuer: contract,
    positionId: uint256Schema,
    locker: contract,
    key: key.refine((pool) => pool.currency0 !== nativeCurrency),
  }),
  z.strictObject({ kind: z.literal("v5"), token: contract, issuer: contract, poolId: hash, key })
    .refine((result) => result.key.currency0 !== nativeCurrency || isNativeAssetKey(result.key, result.token)),
  z.strictObject({ kind: z.literal("registered"), pools }),
  z.strictObject({ kind: z.literal("rejected"), reason: z.enum(structural) }),
  unknown,
]);
export type InputResult = z.output<typeof inputResult>;

const quotes = {
  buy: positive, sale: positive, liquidity: positive,
  spotUsdc: z.string().regex(/^(0|[1-9]\d{0,71})(\.\d{1,48})?$/).refine(value => /[1-9]/.test(value)).optional(),
};
export const checkResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("registered"), digest: hash, ...quotes }),
  z.strictObject({ kind: z.literal("simulated"), readiness, ...quotes }),
  z.strictObject({
    kind: z.literal("failed"),
    reason: z.enum([...structural, "INSUFFICIENT_LIQUIDITY", "SALE_FAILED", "REGISTRATION_DISABLED"]),
  }),
  unknown,
]);
export type CheckResult = z.output<typeof checkResult>;
