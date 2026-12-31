import { getAddress } from "ethers/address";
import { ZeroAddress } from "ethers/constants";
import { hasValidNativeCurrencies } from "../../catalog-contracts/src/native-route.js";
import type { Address, ExecutionRoute, PoolKey } from "./types";

const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid execution route object");
  return v as Record<string, unknown>;
};
const address = (v: unknown, zero = false): Address => {
  if (typeof v !== "string") throw new Error("Invalid route address");
  const a = getAddress(v) as Address;
  if (!zero && a === ZeroAddress) throw new Error("Zero route currency");
  return a;
};
const integer = (v: unknown, min: number, max: number): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error("Invalid route integer");
  return v;
};
const keys = (o: Record<string, unknown>, allowed: string[]) => {
  if (Object.keys(o).some(k => !allowed.includes(k))) throw new Error("Unexpected execution route field");
};
/** Strict boundary shared by HTTP preparation and wallet transaction construction. */
export function parseExecutionRoute(value: unknown): ExecutionRoute {
  const r = object(value);
  if (r.kind === "v3") {
    keys(r, ["kind", "tokens", "fees"]);
    if (!Array.isArray(r.tokens) || !Array.isArray(r.fees) || r.fees.length < 1 || r.fees.length > 2 || r.tokens.length !== r.fees.length + 1)
      throw new Error("V3 routes require one or two hops");
    const tokens = r.tokens.map(t => address(t));
    if (new Set(tokens.map(t => t.toLowerCase())).size !== tokens.length) throw new Error("Cyclic V3 route");
    return { kind: "v3", tokens, fees: r.fees.map(f => integer(f, 1, 0xffffff)) };
  }
  if (r.kind !== "v4") throw new Error("Unsupported route protocol");
  keys(r, ["kind", "pools"]);
  if (!Array.isArray(r.pools) || r.pools.length > 3) throw new Error("Invalid V4 route length");
  const pools: PoolKey[] = r.pools.map(value => {
    const p = object(value); keys(p, ["currency0", "currency1", "fee", "tickSpacing", "hooks"]);
    const currency0 = address(p.currency0, true), currency1 = address(p.currency1);
    if (BigInt(currency0) >= BigInt(currency1)) throw new Error("Unsorted V4 currencies");
    return { currency0, currency1, hooks: address(p.hooks, true), fee: integer(p.fee, 0, 0xffffff), tickSpacing: integer(p.tickSpacing, 1, 8388607) };
  });
  if (!hasValidNativeCurrencies(pools)) throw new Error("Invalid native ETH route");
  return { kind: "v4", pools };
}
export function encodeExecutionRoute(route: ExecutionRoute) {
  const r = parseExecutionRoute(route);
  return r.kind === "v3" ? { protocol: 1, v4: [], tokens: r.tokens, fees: r.fees }
    : { protocol: 0, v4: r.pools, tokens: [], fees: [] };
}
export function decodeExecutionRoute(r: { protocol: bigint; v4: readonly PoolKey[]; tokens: readonly string[]; fees: readonly bigint[] }): ExecutionRoute {
  if (Number(r.protocol) === 1) return parseExecutionRoute({ kind: "v3", tokens: Array.from(r.tokens), fees: Array.from(r.fees, Number) });
  if (Number(r.protocol) !== 0) throw new Error("Unsupported stored route protocol");
  return parseExecutionRoute({ kind: "v4", pools: Array.from(r.v4, p => ({ currency0: p.currency0, currency1: p.currency1, fee: Number(p.fee), tickSpacing: Number(p.tickSpacing), hooks: p.hooks })) });
}
