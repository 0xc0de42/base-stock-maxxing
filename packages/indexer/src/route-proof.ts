import { err, isNativeRoute, ok, type Option, type Result } from "@fusion/catalog-contracts";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  parseAbi,
  zeroAddress,
  type AbiParameterToPrimitiveType,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import type { LocalEvent } from "./events.js";

export const routesAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Route { uint8 protocol; PoolKey[] v4; address[] tokens; uint24[] fees; }",
  "function registerRoute(address asset, address issuer, Route route, uint256 positionId, uint256 deadline)",
  "function legacyRoute(address asset) view returns (Route)",
  "function assetKind(address asset) view returns (uint8)",
  "function routeDigest(address asset) view returns (bytes32)",
  "function clankerTickSpacing(address asset) view returns (int24)",
  "function hook() view returns (address)",
]);
const register = routesAbi[0];
const tuple = register.inputs[2];
type Tuple = AbiParameterToPrimitiveType<typeof tuple>;
type Pool = Tuple["v4"][number];
export type RegisteredPath =
  { kind: "v3"; tokens: readonly Address[]; fees: readonly number[] } | { kind: "v4"; pools: readonly Pool[] };
export type StoredPath = { kind: 2; tickSpacing: number; hook: Address } | { kind: 3; route: Tuple };
export type Registration = Extract<LocalEvent, { eventName: "RouteRegistered" }>["args"];
export type Market = Extract<LocalEvent, { eventName: "ClankerMarketRegistered" }>["args"];
type Proof = { route: RegisteredPath } & (
  { evidence: "calldata-and-state"; attestationPositionId: bigint } | { evidence: "state"; attestationPositionId: null }
);
type Invalid = { code: "INVALID_ROUTE_PROOF" };
const invalid = err({ code: "INVALID_ROUTE_PROOF" } as const);

// These addresses and tiers are fixed in the approved executor bytecode.
// A deployment change must not silently extend the accepted issuer set.
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const weth = "0x4200000000000000000000000000000000000006";
const native = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
const nativeHook = "0x5E320eA6278107968C119942E57d876c5F922AcC";
const v4 = "0xE85A59c628F7d27878ACeB4bf3b35733630083a9";
const v4Hook = "0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC";
export const policyIssuers = {
  v0: "0x250c9FB2b411B48273f69879007803790A6AeA47",
  v1: "0x9B84fcE5Dcd9a38d2D01d5D72373F6b6b067c3e1",
  v2: "0x732560fa1d1A76350b1A500155BA978031B53833",
  v3: "0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E",
  "v3 presale": "0x71cDc0bDF30F5601fb0ac80Cf1d20B771342C035",
  "v3.1": "0x2A787b2362021cC3eEa3C24C4748a6cD5B687382",
  v4,
  v5: native,
} as const;
const attested: readonly string[] = [policyIssuers.v0, policyIssuers.v1];
const registry: readonly string[] = [
  policyIssuers.v2,
  policyIssuers.v3,
  policyIssuers["v3 presale"],
  policyIssuers["v3.1"],
];

function ordered(a: Address, b: Address) {
  return BigInt(a) < BigInt(b) ? { currency0: a, currency1: b } : { currency0: b, currency1: a };
}

// All address values below come from the ABI decoder, in checksum form.
function path(
  { asset, issuer, positionId }: Registration,
  stored: StoredPath,
  market: Option<Market>,
  policy: 1 | 2,
): Result<Tuple, Invalid> {
  if (asset === usdc || asset === weth || asset === zeroAddress || (issuer === native) !== (positionId === 0n))
    return invalid;
  if (stored.kind === 2) {
    if (issuer !== native || stored.hook !== nativeHook || market.kind === "none") return invalid;
    const pool: Pool = { ...ordered(asset, usdc), fee: 0, tickSpacing: stored.tickSpacing, hooks: stored.hook };
    const poolId = keccak256(
      encodeAbiParameters(tuple.components[1].components, [
        pool.currency0,
        pool.currency1,
        pool.fee,
        pool.tickSpacing,
        pool.hooks,
      ]),
    );
    if (
      market.value.asset !== asset ||
      market.value.tickSpacing !== stored.tickSpacing ||
      market.value.poolId !== poolId
    )
      return invalid;
    return ok({ protocol: 0, v4: [pool], tokens: [], fees: [] });
  }
  if (market.kind === "some") return invalid;
  const { protocol, tokens, fees, v4: pools } = stored.route;
  if (protocol === 1) {
    if (
      (!attested.includes(issuer) && !registry.includes(issuer)) ||
      pools.length ||
      fees.length < 1 ||
      fees.length > 2 ||
      tokens.length !== fees.length + 1 ||
      tokens[0] !== usdc ||
      tokens.at(-1) !== asset ||
      (fees.length === 2 && (tokens[1] !== weth || fees[0] !== 100)) ||
      !fees.every((fee) => [100, 500, 3000, 10000].includes(fee))
    )
      return invalid;
  } else {
    if (protocol !== 0 || tokens.length || fees.length || pools.length < 1 || pools.length > 2) return invalid;
    if (isNativeRoute(pools, asset)) return policy === 2 && issuer === native ? ok(stored.route) : invalid;
    const bridge = pools.length === 2;
    const first = pools[0];
    if (
      bridge &&
      (first.currency0 !== weth ||
        first.currency1 !== usdc ||
        first.fee !== 3000 ||
        first.tickSpacing !== 60 ||
        first.hooks !== zeroAddress)
    )
      return invalid;
    const last = pools[pools.length - 1];
    const pair = ordered(asset, bridge ? weth : usdc);
    if (
      last.currency0 !== pair.currency0 ||
      last.currency1 !== pair.currency1 ||
      last.tickSpacing <= 0 ||
      last.tickSpacing > 32767
    )
      return invalid;
    if (issuer === native) {
      if (!bridge || last.fee !== 0 || last.hooks !== nativeHook) return invalid;
    } else if (issuer !== v4 || last.fee !== 0x800000 || last.hooks !== v4Hook) return invalid;
  }
  return ok(stored.route);
}

export function proveRoute(
  event: Registration,
  stored: StoredPath,
  storedDigest: Hash,
  market: Option<Market>,
  direct: Option<{ input: Hex; timestamp: bigint }>,
  policy: 1 | 2 = 1,
): Result<Proof, Invalid> {
  if (event.digest !== storedDigest) return invalid;
  try {
    const verified = path(event, stored, market, policy);
    if (verified.kind === "error") return verified;
    const value = verified.value;
    const encoded = encodeAbiParameters([tuple], [value]);
    if (keccak256(encoded) !== event.digest) return invalid;
    const route: RegisteredPath =
      value.protocol === 1 ? { kind: "v3", tokens: value.tokens, fees: value.fees } : { kind: "v4", pools: value.v4 };
    if (direct.kind === "none") return ok({ route, evidence: "state", attestationPositionId: null });
    const { input, timestamp } = direct.value;
    const { args } = decodeFunctionData({ abi: [register], data: input });
    const [asset, issuer, supplied, positionId, deadline] = args;
    if (
      !isAddressEqual(asset, event.asset) ||
      !isAddressEqual(issuer, event.issuer) ||
      deadline < timestamp ||
      deadline > timestamp + 900n ||
      positionId !== (attested.includes(issuer) ? event.positionId : 0n) ||
      encodeFunctionData({ abi: [register], functionName: "registerRoute", args }) !== input ||
      encodeAbiParameters([tuple], [supplied]) !== encoded
    )
      return invalid;
    return ok({ route, evidence: "calldata-and-state", attestationPositionId: positionId });
  } catch {
    return invalid;
  }
}
