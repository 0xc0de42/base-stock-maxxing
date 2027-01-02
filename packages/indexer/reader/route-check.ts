import { probeAmount } from "./probe.js";
import {
  concatHex,
  encodeAbiParameters,
  formatUnits,
  keccak256,
  maxUint256,
  parseAbiItem,
  parseAbiParameters,
  toHex,
  zeroHash,
} from "viem";
import { localVerifier } from "../../catalog-contracts/src/fork-operations.js";
import { routesAbi } from "../src/route-proof.js";
import type { ReaderConfig } from "./manifest.js";
import {
  manager,
  permitted,
  ready,
  routeTuple,
  usdc,
  validSavedPath,
  v3Factory,
  weth,
  type Path,
} from "./route-policy.js";
import { call, type RouteRpc } from "./route-rpc.js";
import type { CheckResult, CheckTask } from "./route-store.js";
import type { VerifiedHead } from "./verification.js";

const v3Quoter = "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a";
const v4Quoter = "0x0d5e0f971ed27fbff6c2837bf31316121532048d";
const decimals = parseAbiItem("function decimals() view returns (uint8)");
const factory = parseAbiItem("function factory() view returns (address)");
const weth9 = parseAbiItem("function WETH9() view returns (address)");
const liquidity = parseAbiItem("function liquidity() view returns (uint128)");
const slot0 = parseAbiItem("function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)");
const poolManager = parseAbiItem("function poolManager() view returns (address)");
const extsload = parseAbiItem("function extsload(bytes32) view returns (bytes32)");
const v3Buy = parseAbiItem("function quoteExactOutput(bytes,uint256) returns (uint256,uint160[],uint32[],uint256)");
const v3Sale = parseAbiItem("function quoteExactInput(bytes,uint256) returns (uint256,uint160[],uint32[],uint256)");
const v4Buy = parseAbiItem(
  "function quoteExactOutput((address,(address,uint24,int24,address,bytes)[],uint128)) returns (uint256,uint256)",
);
const v4Sale = parseAbiItem(
  "function quoteExactInput((address,(address,uint24,int24,address,bytes)[],uint128)) returns (uint256,uint256)",
);

const unsupported = { kind: "failed", reason: "UNSUPPORTED_POOL" } as const;
const disabled = { kind: "failed", reason: "REGISTRATION_DISABLED" } as const;
const illiquid = { kind: "failed", reason: "INSUFFICIENT_LIQUIDITY" } as const;
const missing = { kind: "unknown", reason: "RPC_FAILURE" } as const;
const indexing = { kind: "unknown", reason: "INDEXING" } as const;
type Failure = Extract<CheckResult, { kind: "failed" | "unknown" }>;

type Spot = { kind: "spot"; amount: bigint; liquidity: bigint; spotUsdc: string };

export async function marketRatio(rpc: RouteRpc, { route, poolRefs }: Pick<CheckTask, "route" | "poolRefs">) {
  let numerator = 1n;
  let denominator = 1n;
  let depth = maxUint256;
  let currency: string = usdc;
  for (const [i, pool] of poolRefs.entries()) {
    let price: bigint, liquid: bigint, forward: boolean;
    if (route.kind === "v3") {
      const state = await rpc.batch("validation", [call(pool, slot0), call(pool, liquidity)]);
      if (state.kind === "error") return missing;
      const [[sqrt, , , , , , unlocked], [amount]] = state.value;
      if (!unlocked) return illiquid;
      price = sqrt;
      liquid = amount;
      forward = route.tokens[i] < route.tokens[i + 1];
    } else {
      // StateLibrary (v4-core 1.0.2): slot0 at pools[id], liquidity at +3.
      // Read only the ordered, digest-checked references of this saved path.
      const slot = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,uint256"), [pool, 6n]));
      const offset = toHex((BigInt(slot) + 3n) & maxUint256, { size: 32 });
      const state = await rpc.batch("validation", [call(manager, extsload, slot), call(manager, extsload, offset)]);
      if (state.kind === "error") return missing;
      const [[word], [raw]] = state.value;
      price = BigInt.asUintN(160, BigInt(word));
      liquid = BigInt.asUintN(128, BigInt(raw));
      const { currency0, currency1 } = route.pools[i];
      if (currency !== currency0 && currency !== currency1) return unsupported;
      forward = currency0 === currency;
      currency = forward ? currency1 : currency0;
    }
    if (price === 0n || liquid === 0n) return illiquid;
    if (liquid < depth) depth = liquid;
    const square = price * price;
    numerator *= forward ? square : 1n << 192n;
    denominator *= forward ? 1n << 192n : square;
  }
  return { kind: "ratio", numerator, denominator, depth } as const;
}

async function spot(rpc: RouteRpc, task: CheckTask, precision: number): Promise<Spot | Failure> {
  const ratio = await marketRatio(rpc, task);
  if (ratio.kind !== "ratio") return ratio;
  const { numerator, denominator, depth } = ratio;
  // Round exactly once, even when the price crosses a bridge.
  const amount = probeAmount(numerator, denominator);
  if (!amount) return illiquid;
  // The ratio is raw token units per raw USDC unit. Invert the unrounded
  // ratio for display. 48 decimal places preserve even a 127-bit probe.
  const scaled = (denominator * 10n ** BigInt(precision + 48 - 6)) / numerator;
  return { kind: "spot", amount, liquidity: depth, spotUsdc: formatUnits(scaled, 48) };
}

function v3Path(route: Extract<Path, { kind: "v3" }>) {
  const { tokens, fees } = route;
  return concatHex([
    tokens[fees.length],
    ...fees.map((_, i) => {
      const index = fees.length - 1 - i;
      return concatHex([toHex(fees[index], { size: 3 }), tokens[index]]);
    }),
  ]);
}

async function quotes(rpc: RouteRpc, { route, token }: CheckTask, amount: bigint) {
  if (route.kind === "v3") {
    const binding = await rpc.batch("validation", [call(v3Quoter, factory), call(v3Quoter, weth9)]);
    if (binding.kind === "error") return missing;
    if (binding.value[0][0].toLowerCase() !== v3Factory || binding.value[1][0].toLowerCase() !== weth)
      return unsupported;
  } else {
    const binding = await rpc.batch("validation", [call(v4Quoter, poolManager)]);
    if (binding.kind === "error") return missing;
    if (binding.value[0][0].toLowerCase() !== manager) return unsupported;
  }
  function request(side: "buy" | "sale") {
    // V3 encodes exact output backwards, identical to the return sale.
    if (route.kind === "v3") return rpc.direct(call(v3Quoter, side === "buy" ? v3Buy : v3Sale, v3Path(route), amount));
    // Both approved bridges have USDC as currency1. Keep currency0 intact
    // (including native ETH) so both full-path quotes execute the actual hook.
    const path = route.pools.map(
      (pool, i) => [i === 0 ? usdc : route.pools[0].currency0, pool.fee, pool.tickSpacing, pool.hooks, "0x"] as const,
    );
    if (side === "sale") path.reverse();
    return rpc.direct(call(v4Quoter, side === "buy" ? v4Buy : v4Sale, [token, path, amount]));
  }

  // Preserve discovery.verifyQuotes: budget for 1% slippage and the maximum
  // inclusive 10% vault fee. A caller-specific funded review remains separate.
  const buy = await request("buy");
  if (buy.kind === "error") return buy.error.code === "REVERTED" ? illiquid : missing;
  const [spend] = buy.value;
  if (spend === 0n || spend * 101n > 5_000_000n * 90n) return illiquid;
  const sale = await request("sale");
  if (sale.kind === "error" && sale.error.code !== "REVERTED") return missing;
  if (sale.kind === "error" || (((sale.value[0] * 90n) / 100n) * 99n) / 100n === 0n)
    return { kind: "failed", reason: "SALE_FAILED" } as const;
  return { kind: "quoted", buy: spend.toString(), sale: sale.value[0].toString() } as const;
}

export async function checkSavedRoute(
  config: ReaderConfig,
  head: VerifiedHead,
  rpc: RouteRpc,
  task: CheckTask,
): Promise<CheckResult> {
  if (!permitted(task) || !validSavedPath(task)) return unsupported;
  const { token, route, registration } = task;
  const { executor } = config.manifest.sources[0].contracts;
  const code = await rpc.code(token);
  if (code.kind === "error") return missing;
  if (!code.value) return { kind: "failed", reason: "NOT_ON_FORK" };
  const [register, , assetKind, routeDigest] = routesAbi;
  const current = await rpc.batch("validation", [
    call(token, decimals),
    call(executor, assetKind, token),
    call(executor, routeDigest, token),
  ]);
  if (current.kind === "error") return missing;
  const [[precision], [kind], [digest]] = current.value;
  const expected = task.version === "v5" && route.kind === "v4" && route.pools.length === 1 ? 2 : 3;
  if (precision > 18 || (kind !== 0 && kind !== expected)) return unsupported;
  if (registration) {
    if (kind !== expected || digest !== task.digest) return unsupported;
  } else {
    if (kind === expected) return indexing;
    if (digest !== zeroHash) return unsupported;
    if (!ready(task, Date.now())) return disabled;
  }

  const market = await spot(rpc, task, precision);
  if (market.kind !== "spot") return market;
  const result = await quotes(rpc, task, market.amount);
  if (result.kind !== "quoted") return result;
  const evidence = {
    buy: result.buy,
    sale: result.sale,
    liquidity: market.liquidity.toString(),
    spotUsdc: market.spotUsdc,
    tokenDecimals: precision,
  };
  if (registration) return { kind: "registered", digest, ...evidence };

  // The verifier address is bound during verifyDeployment. The only operation
  // sent here is eth_call, pinned to the same hash as the quotes.
  if (!task.readiness || !ready(task, Date.now())) return disabled;
  const simulation = await rpc.direct(
    call(
      executor,
      register,
      token,
      task.issuer,
      routeTuple(route),
      BigInt(task.attestationPositionId),
      head.timestamp + 600n,
    ),
    localVerifier,
  );
  if (simulation.kind === "error") return simulation.error.code === "REVERTED" ? unsupported : missing;
  return ready(task, Date.now()) ? { kind: "simulated", readiness: task.readiness, ...evidence } : disabled;
}
