import { z } from "zod";
import { addressSchema, hashSchema, uint256Schema as units } from "./primitives.js";

const address = addressSchema.refine(a => !/^0x0{40}$/.test(a));
const positive = units.refine(n => n !== "0");
const rate = z.int().min(1_000_000).max(10_000_000);
const bps = z.int().min(0).max(10_000);
const common = { sender: address, blockHash: hashSchema, limit: positive, deadline: positive };
const trade = { ...common, vault: address, shares: positive };
const creation = z.strictObject({
  ...common, kind: z.literal("create"), name: z.string().min(1).max(100), symbol: z.string().min(1).max(25),
  metadataURI: z.string().max(2048), salt: hashSchema, assets: z.array(address).min(1).max(10),
  amounts: z.array(positive).min(1).max(10),
  /** Version 6 requires the weights of its allocator. The plain vault refuses them. */
  weights: z.tuple([bps, bps, bps, z.literal(0), z.literal(0)]).optional(),
  fees: z.strictObject({ depositRate: rate, withdrawalRate: rate, accumulationBps: bps }),
}).refine(c => c.assets.length === c.amounts.length && new Set(c.assets.map(a => a.toLowerCase())).size === c.assets.length
  && (!c.weights || (c.weights[0] === c.fees.accumulationBps && c.weights.reduce((a, b) => a + b, 0) === 10000))
  && Number(c.limit) <= 5_000_000);

export const nestedActionSchema = z.discriminatedUnion("kind", [
  creation, z.strictObject({ ...trade, kind: z.literal("deposit") }), z.strictObject({ ...trade, kind: z.literal("redeem") }),
]);
const leg = z.strictObject({
  asset: address, amount: units, usdc: units, pools: z.array(z.string().min(1).max(320)).max(16),
});
const invocation = z.strictObject({
  vault: address, holder: address, shares: positive, cash: units, gross: positive, net: positive,
  totalFee: units, protocol: units, basket: units, creatorFee: units,
  /** Only version 6 credits an allocator. Absent for the plain vault, never zero. */
  avantis: units.optional(),
  refund: units, legs: z.array(leg).min(1).max(10),
});
export const nestedSimulationSchema = z.strictObject({
  action: nestedActionSchema, factory: address, target: address, calldataHash: hashSchema,
  funding: z.enum(["approved", "simulated-approval", "shares"]), allowance: units, usdcBalance: units,
  shareBalance: units, gasUsed: positive, parent: invocation, children: z.array(invocation).max(10),
});
export const nestedSimulationErrorSchema = z.strictObject({
  code: z.enum(["INVALID_ACTION", "WRONG_FORK", "WRONG_FACTORY", "STALE_HASH", "UNSUPPORTED", "INCOMPLETE",
    "INSUFFICIENT_FUNDS", "REVERTED", "TIMEOUT", "BUSY", "CANCELLED", "RESPONSE_LIMIT", "RPC_UNAVAILABLE", "GAS_LIMIT"]),
});
export type NestedAction = z.infer<typeof nestedActionSchema>;
export type NestedSimulation = z.infer<typeof nestedSimulationSchema>;
export type NestedSimulationError = z.infer<typeof nestedSimulationErrorSchema>;
