import { AbiCoder } from "ethers/abi";
import { keccak256 } from "ethers/crypto";
import { assertNever, err, ok, type Result } from "@fusion/catalog-contracts";
import {
  isNativeRoute,
  nativeBridge,
  nativeCurrency,
} from "../../../../packages/catalog-contracts/src/native-route.js";
import {
  path,
  savedPath,
  type InputResult,
  type LaunchFacts,
  type V3Pool,
} from "../../../../packages/catalog-contracts/src/route-evidence.js";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../../packages/catalog-domain/src/clanker-deployments.js";
import { encodeExecutionRoute, parseExecutionRoute } from "../../../../packages/fusion-read/src/executionRoutes.js";
import { ROUTE_TUPLE } from "../../../../packages/fusion-read/src/indexAbi.js";
import type { Address, ExecutionRoute, PoolKey } from "../../../../packages/fusion-read/src/types.js";

const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const weth = "0x4200000000000000000000000000000000000006";
const v3Factory = "0x33128a8fc17869897dce68ed026d694621f6fdfd";
const v4Hook = "0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc";
const v5Hook = "0x5e320ea6278107968c119942e57d876c5f922acc";
const spacing = new Map([
  [100, 1],
  [500, 10],
  [3000, 60],
  [10000, 200],
]);
const bridge: PoolKey = {
  currency0: weth,
  currency1: usdc,
  fee: 3000,
  tickSpacing: 60,
  hooks: "0x0000000000000000000000000000000000000000",
};
const coder = AbiCoder.defaultAbiCoder();
type Rejection = Extract<InputResult, { kind: "rejected" }>["reason"];
type Resolution = Result<
  { route: ExecutionRoute; digest: string; poolRefs: string[]; attestationPositionId: string },
  Rejection
>;
const unsupported = err("UNSUPPORTED_POOL" as const);
const invalidQuote = err("UNSUPPORTED_CURRENCY" as const);

function quote(token: Address, a: Address, b: Address) {
  if (a >= b) return null;
  return a === token ? b : b === token ? a : null;
}

function validV3Pools(route: Extract<ExecutionRoute, { kind: "v3" }>, pools: V3Pool[]): boolean {
  return (
    pools.length === route.fees.length &&
    pools.every((pool, i) => {
      const [token0, token1] = [route.tokens[i], route.tokens[i + 1]].sort();
      return (
        pool.factory === v3Factory &&
        pool.token0 === token0 &&
        pool.token1 === token1 &&
        pool.fee === route.fees[i] &&
        pool.tickSpacing === spacing.get(pool.fee)
      );
    })
  );
}

function poolId(key: PoolKey): string {
  return keccak256(
    coder.encode(
      ["address", "address", "uint24", "int24", "address"],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

// Use the same ABI boundary when the path comes from Ponder, discovery or
// a saved definition. Liquidity, prices and signer state never enter policy.
function validate(facts: LaunchFacts, candidate: unknown, refs: string[], policy: number): Resolution {
  const { token, issuer, version, paired, poolId: launchPool, positionId, registration } = facts;
  const deployment = BASE_CLANKER_DEPLOYMENTS.find((d) => d.version === version);
  const attested = version === "v0" || version === "v1";
  const v3 = version !== "v4" && version !== "v5";
  if (
    (policy !== 1 && policy !== 2) ||
    deployment?.factory.toLowerCase() !== issuer ||
    token === usdc ||
    token === weth ||
    (v3 && (!positionId || positionId === "0")) ||
    (registration && positionId !== null && registration.positionId !== positionId) ||
    (registration && (registration.positionId === "0") !== (version === "v5"))
  )
    return unsupported;
  const parsed = path.safeParse(candidate);
  if (!parsed.success) return unsupported;
  const route = parsed.data;
  try {
    const encoded = encodeExecutionRoute(parseExecutionRoute(route));
    const digest = keccak256(coder.encode([ROUTE_TUPLE], [encoded]));
    if (
      registration &&
      (digest !== registration.digest ||
        coder.encode([ROUTE_TUPLE], [encodeExecutionRoute(registration.route)]) !==
          coder.encode([ROUTE_TUPLE], [encoded]))
    )
      return unsupported;
    if (route.kind === "v3") {
      const { tokens, fees } = route;
      if (
        !v3 ||
        tokens[0] !== usdc ||
        tokens.at(-1) !== token ||
        fees.some((f) => !spacing.has(f)) ||
        (fees.length === 2 && (tokens[1] !== weth || fees[0] !== 100)) ||
        refs.length !== fees.length ||
        new Set(refs).size !== refs.length ||
        refs.some((r) => !/^0x[0-9a-f]{40}$/.test(r) || r === bridge.hooks)
      )
        return unsupported;
      if (paired !== null && paired !== tokens.at(-2)) return invalidQuote;
      if (
        facts.position &&
        (quote(token, facts.position.token0, facts.position.token1) !== tokens.at(-2) ||
          facts.position.fee !== fees.at(-1))
      )
        return unsupported;
    } else {
      const { pools } = route;
      const last = pools[pools.length - 1];
      const first = pools[0];
      const native = isNativeRoute(pools, token);
      if (native && policy !== 2) return invalidQuote;
      if (native && (version !== "v5" || launchPool === null)) return unsupported;
      if (
        v3 ||
        last.tickSpacing > 32767 ||
        (pools.length === 2 &&
          !native &&
          (first.currency0 !== weth ||
            first.currency1 !== usdc ||
            first.fee !== bridge.fee ||
            first.tickSpacing !== bridge.tickSpacing ||
            first.hooks !== bridge.hooks))
      )
        return unsupported;
      const currency = quote(token, last.currency0, last.currency1);
      if (!currency) return unsupported;
      const expected = native ? nativeCurrency : pools.length === 2 ? weth : usdc;
      if (currency !== paired || currency !== expected) return invalidQuote;
      if (last.hooks !== (version === "v5" ? v5Hook : v4Hook)) return err("UNSUPPORTED_HOOK");
      if (last.fee !== (version === "v5" ? 0 : 0x800000)) return unsupported;
      const ids = pools.map(poolId);
      if (launchPool !== null && ids.at(-1) !== launchPool) return unsupported;
      if (refs.length && (refs.length !== ids.length || refs.some((ref, i) => ref !== ids[i]))) return unsupported;
      refs = ids;
    }
    return ok({ route, digest, poolRefs: refs, attestationPositionId: attested && positionId ? positionId : "0" });
  } catch {
    // The shared parser and ABI encoder throw on invalid external tuples.
    return unsupported;
  }
}

export function validateSavedRoute(facts: LaunchFacts, raw: unknown, policy = 1): boolean {
  const parsed = savedPath.safeParse(raw);
  if (!parsed.success) return false;
  const { route, digest, poolRefs, attestationPositionId } = parsed.data;
  const result = validate(facts, route, poolRefs, policy);
  return (
    result.kind === "ok" &&
    result.value.digest === digest &&
    result.value.attestationPositionId === attestationPositionId
  );
}

type StructuralInput = Exclude<InputResult, { kind: "unknown" }>;
export function buildRoute(facts: LaunchFacts, input: StructuralInput | null, policy = 1): Resolution {
  const { token, issuer, version, positionId, registration } = facts;
  if (registration) {
    if (registration.route.kind === "v4") return validate(facts, registration.route, [], policy);
    if (input?.kind === "rejected") return err(input.reason);
    if (input?.kind !== "registered" || !validV3Pools(registration.route, input.pools)) return unsupported;
    return validate(
      facts,
      registration.route,
      input.pools.map((p) => p.address),
      policy,
    );
  }
  if (!input) return unsupported;
  switch (input.kind) {
    case "registered":
      return unsupported;
    case "rejected":
      return err(input.reason);
    case "v3": {
      if (input.token !== token || positionId !== input.positionId) return unsupported;
      const currency = quote(token, input.token0, input.token1);
      if (!currency) return unsupported;
      if (currency !== weth && currency !== usdc) return invalidQuote;
      const route: ExecutionRoute =
        currency === weth
          ? { kind: "v3", tokens: [usdc, weth, token], fees: [100, input.fee] }
          : { kind: "v3", tokens: [usdc, token], fees: [input.fee] };
      if (!validV3Pools(route, input.pools)) return unsupported;
      return validate(
        facts,
        route,
        input.pools.map((p) => p.address),
        policy,
      );
    }
    case "v4":
    case "v5": {
      if (input.kind !== version || input.token !== token || input.issuer !== issuer) return unsupported;
      if (input.kind === "v4" && (input.positionId === "0" || (positionId !== null && input.positionId !== positionId)))
        return unsupported;
      const { key } = input;
      const currency = quote(token, key.currency0, key.currency1);
      if (!currency) return unsupported;
      const pools = currency === nativeCurrency ? [nativeBridge, key] : currency === weth ? [bridge, key] : [key];
      const resolved = validate(facts, { kind: "v4", pools }, [], policy);
      if (input.kind === "v5" && resolved.kind === "ok" && resolved.value.poolRefs.at(-1) !== input.poolId)
        return unsupported;
      return resolved;
    }
    default:
      return assertNever(input);
  }
}
