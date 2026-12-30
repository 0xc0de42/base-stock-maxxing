import { assertNever } from "@fusion/catalog-contracts";
import { parseAbiItem, zeroAddress, zeroHash } from "viem";
import { isNativeAssetKey } from "../../catalog-contracts/src/native-route.js";
import type { InputResult, InputTask, V3Pool } from "./route-store.js";
import {
  manager,
  nativeHook,
  ordered,
  permitted,
  poolId,
  spacing,
  usdc,
  v3Factory,
  v4Hook,
  validRegistration,
  weth,
  type Path,
} from "./route-policy.js";
import { call, type RouteRpc } from "./route-rpc.js";

const positions = "0x03a520b32c04bf3beef7beb72e919cf822ed34f1";
const registry = parseAbiItem("function deploymentInfoForToken(address) view returns (address,uint256,address)");
const position = parseAbiItem(
  "function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128,uint256,uint256,uint128,uint128)",
);
const getPool = parseAbiItem("function getPool(address,address,uint24) view returns (address)");
const owner = parseAbiItem("function factory() view returns (address)");
const token0 = parseAbiItem("function token0() view returns (address)");
const token1 = parseAbiItem("function token1() view returns (address)");
const fee = parseAbiItem("function fee() view returns (uint24)");
const tickSpacing = parseAbiItem("function tickSpacing() view returns (int24)");
const v4Registry = parseAbiItem("function deploymentInfoForToken(address) view returns (address,address,address)");
const rewards = parseAbiItem(
  "function tokenRewards(address) view returns ((address token,(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,uint256 positionId,uint256 numPositions,uint16[] rewardBps,address[] rewardAdmins,address[] rewardRecipients))",
);
const launched = parseAbiItem("function isLaunchToken(address) view returns (bool)");
const hook = parseAbiItem("function hook() view returns (address)");
const poolManager = parseAbiItem("function poolManager() view returns (address)");
const rights = parseAbiItem(
  "function creatorRights(address) view returns ((address,address,address,address,bytes32,bool))",
);
// ClankerV5Spec.sol public getter, including every trailing configuration word.
const config = parseAbiItem(
  "function poolConfig(bytes32) view returns (bool,bool,address,address,address,address,(uint32,uint32,uint32,address),(uint32,uint32),uint48,bool,address,address,(uint32,uint32,uint32,uint32,uint32,uint32,uint256))",
);

const missing = { kind: "unknown", reason: "RPC_FAILURE" } as const;
const incomplete = { kind: "unknown", reason: "INDEXING" } as const;
const unsupported = { kind: "rejected", reason: "UNSUPPORTED_POOL" } as const;
const currency = { kind: "rejected", reason: "UNSUPPORTED_CURRENCY" } as const;
const unsupportedHook = { kind: "rejected", reason: "UNSUPPORTED_HOOK" } as const;

type V3 = Extract<Path, { kind: "v3" }>;
export async function pools(
  rpc: RouteRpc,
  route: V3,
): Promise<Extract<InputResult, { kind: "registered" | "rejected" | "unknown" }>> {
  const refs = await rpc.batch(
    "structural",
    route.fees.map((tier, i) => call(v3Factory, getPool, route.tokens[i], route.tokens[i + 1], tier)),
  );
  if (refs.kind === "error" || refs.value.some(([pool]) => pool === zeroAddress)) return missing;
  const evidence: V3Pool[] = [];
  for (const [i, [address]] of refs.value.entries()) {
    const result = await rpc.batch("structural", [
      call(address, owner),
      call(address, token0),
      call(address, token1),
      call(address, fee),
      call(address, tickSpacing),
    ]);
    if (result.kind === "error") return missing;
    const [[factory], [a], [b], [tier], [ticks]] = result.value;
    const pair = ordered(route.tokens[i], route.tokens[i + 1]);
    if (
      factory.toLowerCase() !== v3Factory ||
      a.toLowerCase() !== pair.currency0 ||
      b.toLowerCase() !== pair.currency1 ||
      tier !== route.fees[i] ||
      spacing.get(tier) !== ticks
    )
      return unsupported;
    evidence.push({ address, factory, token0: a, token1: b, fee: tier, tickSpacing: ticks });
  }
  return { kind: "registered", pools: evidence };
}

async function v3(rpc: RouteRpc, task: InputTask): Promise<InputResult> {
  const { token, version } = task;
  let id = task.positionId;
  if (version !== "v0" && version !== "v1") {
    const entry = await rpc.batch("structural", [call(task.issuer, registry, token)]);
    if (entry.kind === "error") return missing;
    const [[asset, resolved]] = entry.value;
    if (asset === zeroAddress || resolved === 0n) return missing;
    if (asset.toLowerCase() !== token || (id !== null && id !== resolved.toString())) return unsupported;
    id = resolved.toString();
  }
  if (id === null) return incomplete;
  if (id === "0") return unsupported;
  let lp = task.position;
  if (!lp) {
    const result = await rpc.batch("structural", [call(positions, position, BigInt(id))]);
    if (result.kind === "error") return missing;
    const [[, , token0, token1, fee]] = result.value;
    if (token0 === zeroAddress || token1 === zeroAddress) return missing;
    lp = { token0, token1, fee };
  }
  const a = lp.token0.toLowerCase(),
    b = lp.token1.toLowerCase();
  if (a >= b || (a !== token && b !== token) || !spacing.has(lp.fee)) return unsupported;
  const paired = a === token ? b : a;
  if (paired !== usdc && paired !== weth) return currency;
  if (task.paired !== null && task.paired !== paired) return unsupported;
  const route: V3 =
    paired === usdc
      ? { kind: "v3", tokens: [usdc, token], fees: [lp.fee] }
      : { kind: "v3", tokens: [usdc, weth, token], fees: [100, lp.fee] };
  const result = await pools(rpc, route);
  if (result.kind !== "registered") return result;
  return { kind: "v3", token, positionId: id, ...lp, pools: result.pools };
}

async function v4(rpc: RouteRpc, { token, issuer, paired, poolId: expected }: InputTask): Promise<InputResult> {
  const entry = await rpc.batch("structural", [call(issuer, v4Registry, token)]);
  if (entry.kind === "error") return missing;
  const [[asset, registeredHook, locker]] = entry.value;
  if (asset === zeroAddress || locker === zeroAddress) return missing;
  if (asset.toLowerCase() !== token) return unsupported;
  if (registeredHook.toLowerCase() !== v4Hook) return unsupportedHook;
  const result = await rpc.batch("structural", [call(locker, owner), call(locker, rewards, token)]);
  if (result.kind === "error") return missing;
  const [[factory], [reward]] = result.value;
  const { poolKey: key, positionId } = reward;
  if (
    factory.toLowerCase() !== issuer ||
    reward.token.toLowerCase() !== token ||
    positionId === 0n ||
    key.fee !== 0x800000 ||
    key.tickSpacing <= 0 ||
    key.tickSpacing > 32767
  )
    return unsupported;
  if (key.hooks.toLowerCase() !== v4Hook) return unsupportedHook;
  const a = key.currency0.toLowerCase(),
    b = key.currency1.toLowerCase();
  if (a >= b || (a !== token && b !== token)) return unsupported;
  const quote = a === token ? b : a;
  if (quote !== usdc && quote !== weth) return currency;
  if ((paired !== null && paired !== quote) || (expected !== null && expected !== poolId(key))) return unsupported;
  return { kind: "v4", token, issuer, positionId: positionId.toString(), locker, key };
}

async function v5(rpc: RouteRpc, task: InputTask): Promise<InputResult> {
  const { token, issuer, paired, poolId: expected } = task;
  const binding = await rpc.batch("structural", [
    call(issuer, launched, token),
    call(token, owner),
    call(issuer, rights, token),
    call(issuer, hook),
    call(issuer, poolManager),
    call(nativeHook, owner),
    call(nativeHook, poolManager),
    call(issuer, tickSpacing),
  ]);
  if (binding.kind === "error") return missing;
  const [[member], [factory], [[, , , , id]], [boundHook], [factoryManager], [hookFactory], [hookManager], [ticks]] =
    binding.value;
  if (!member || id === zeroHash) return missing;
  if (
    boundHook.toLowerCase() !== nativeHook ||
    hookFactory.toLowerCase() !== issuer ||
    hookManager.toLowerCase() !== manager
  )
    return unsupportedHook;
  if (
    factory.toLowerCase() !== issuer ||
    factoryManager.toLowerCase() !== manager ||
    ticks <= 0 ||
    ticks > 32767 ||
    (expected !== null && id !== expected)
  )
    return unsupported;
  const result = await rpc.batch("structural", [call(nativeHook, config, id)]);
  if (result.kind === "error") return missing;
  const [[initialized, tokenFirst, asset, quote]] = result.value;
  if (!initialized) return missing;
  const tokenIsFirst = BigInt(token) < BigInt(quote);
  if (asset.toLowerCase() !== token || tokenFirst !== tokenIsFirst) return unsupported;
  const key = { ...ordered(token, quote), tickSpacing: ticks, fee: 0, hooks: nativeHook } as const;
  if (quote === zeroAddress) {
    if (task.fork.policy !== 2) return currency;
    if (paired === null || expected === null) return incomplete;
    if (!isNativeAssetKey(key, token)) return unsupported;
  } else if (quote.toLowerCase() !== usdc && quote.toLowerCase() !== weth) return currency;
  if (poolId(key) !== id || (paired !== null && paired !== quote.toLowerCase())) return unsupported;
  return { kind: "v5", token, issuer, poolId: id, key };
}

// Registered V4 paths are complete in the projection and never require this
// job. An indexed V3 path needs only the canonical addresses of its pools.
export async function collectRouteInput(rpc: RouteRpc, task: InputTask): Promise<InputResult> {
  if (!permitted(task)) return unsupported;
  if (task.registration) {
    if (!validRegistration(task)) return unsupported;
    return task.registration.route.kind === "v3" ? pools(rpc, task.registration.route) : incomplete;
  }
  switch (task.version) {
    case "v0":
    case "v1":
    case "v2":
    case "v3":
    case "v3 presale":
    case "v3.1":
      return v3(rpc, task);
    case "v4":
      return v4(rpc, task);
    case "v5":
      return v5(rpc, task);
    default:
      return assertNever(task.version);
  }
}
