import { none, some, type Option } from "@fusion/catalog-contracts";
import { encodeAbiParameters, keccak256, parseAbiItem, zeroAddress, type Address, type Hash } from "viem";
import { z } from "zod";
import { path } from "../../catalog-contracts/src/route-evidence.js";
import { routesAbi } from "../src/route-proof.js";
import { marketRatio } from "./route-check.js";
import { pools } from "./route-input.js";
import { ordered, poolId, usdc, routeTuple, type Path } from "./route-policy.js";
import { call, type RouteRpc } from "./route-rpc.js";

export interface HeldAsset {
  vault: Address;
  factory: Address;
  executor: Address;
  asset: Address;
  version: 2 | 5;
  registration: Hash | null;
}
type Ratio = { numerator: bigint; denominator: bigint; method: "aerodrome" | "v3" | "v4" };
export type BasketPrice = HeldAsset & Ratio;

const [register, legacyRoute, kind, digest, spacing, hook] = routesAbi;
// V2 allows three V4 legs. Do not widen the policy-1 route-check schema.
const legacyPath = z.discriminatedUnion("kind", [
  path.options[0],
  path.options[1].extend({
    pools: z
      .array(path.options[1].shape.pools.element.refine((key) => key.currency0 !== zeroAddress))
      .min(1)
      .max(3),
  }),
]);
const stored = { ...legacyRoute, name: "executionRoute" } as const;
const stockPool = parseAbiItem("function stockPool(address) view returns (address)");
const token0 = parseAbiItem("function token0() view returns (address)");
const token1 = parseAbiItem("function token1() view returns (address)");
const slot0 = parseAbiItem("function slot0() view returns (uint160,int24,uint16,uint16,uint16,bool)");
const liquidity = parseAbiItem("function liquidity() view returns (uint128)");

// Use the executor's actual pool and verify its currency order. The catalog
// and its eligibility filters play no role in valuing existing collateral.
async function stock(rpc: RouteRpc, { executor, asset }: HeldAsset): Promise<Option<Ratio>> {
  const pool = await rpc.batch("structural", [call(executor, stockPool, asset)]);
  if (pool.kind === "error" || pool.value[0][0] === zeroAddress) return none();
  const address = pool.value[0][0];
  const result = await rpc.batch("validation", [
    call(address, token0),
    call(address, token1),
    call(address, slot0),
    call(address, liquidity),
  ]);
  if (result.kind === "error") return none();
  const [[first], [second], [sqrt, , , , , unlocked], [depth]] = result.value;
  const { currency0, currency1 } = ordered(usdc, asset);
  if (!sqrt || !depth || !unlocked || first.toLowerCase() !== currency0 || second.toLowerCase() !== currency1)
    return none();
  const square = sqrt * sqrt;
  const unit = 1n << 192n;
  return some({
    method: "aerodrome",
    numerator: currency0 === usdc ? unit : square,
    denominator: currency0 === usdc ? square : unit,
  });
}

async function pricePath(rpc: RouteRpc, asset: Address, route: Path): Promise<Option<Ratio>> {
  const poolRefs: Address[] = [];
  if (route.kind === "v3") {
    if (
      new Set(route.tokens).size !== route.tokens.length ||
      route.tokens.length !== route.fees.length + 1 ||
      route.tokens[0] !== usdc ||
      route.tokens.at(-1) !== asset
    )
      return none();
    const resolved = await pools(rpc, route);
    if (resolved.kind !== "registered") return none();
    poolRefs.push(...resolved.pools.map((pool) => pool.address));
  } else {
    let current: Address = usdc;
    const seen = new Set([current]);
    for (const pool of route.pools) {
      if (
        pool.currency0 >= pool.currency1 ||
        pool.tickSpacing < 1 ||
        pool.tickSpacing > 32767 ||
        (pool.currency0 !== current && pool.currency1 !== current)
      )
        return none();
      current = pool.currency0 === current ? pool.currency1 : pool.currency0;
      if (seen.has(current)) return none();
      seen.add(current);
      poolRefs.push(poolId(pool));
    }
    if (current !== asset) return none();
  }
  const ratio = await marketRatio(rpc, { route, poolRefs });
  return ratio.kind === "ratio"
    ? some({ method: route.kind, numerator: ratio.denominator, denominator: ratio.numerator })
    : none();
}

async function price(rpc: RouteRpc, item: HeldAsset, indexed: boolean): Promise<Option<Ratio>> {
  const { asset, executor, vault, version, registration } = item;
  let route: Path;
  if (version === 5) {
    const policy = await rpc.batch("validation", [call(executor, kind, asset)]);
    if (policy.kind === "error") return none();
    const type = policy.value[0][0];
    if (type === 1) return stock(rpc, item);
    if (type !== 2 && type !== 3) return none();
    if (indexed) {
      if (!registration) return none();
      const proof = await rpc.batch("validation", [call(executor, digest, asset)]);
      if (proof.kind === "error" || proof.value[0][0] !== registration) return none();
    }
    if (type === 2) {
      const market = await rpc.batch("structural", [call(executor, spacing, asset), call(executor, hook)]);
      if (market.kind === "error") return none();
      const [[tickSpacing], [hooks]] = market.value;
      if (hooks === zeroAddress) return none();
      route = { kind: "v4", pools: [{ ...ordered(usdc, asset), tickSpacing, hooks, fee: 0 }] };
    } else {
      const result = await readRoute(rpc, executor, asset, legacyRoute);
      if (result.kind === "none") return none();
      route = result.value;
    }
  } else {
    const result = await readRoute(rpc, vault, asset, stored);
    if (result.kind === "none") return none();
    route = result.value;
  }
  if (indexed) {
    if (keccak256(encodeAbiParameters([register.inputs[2]], [routeTuple(route)])) !== registration) return none();
  }
  return pricePath(rpc, asset, route);
}

async function readRoute(
  rpc: RouteRpc,
  target: Address,
  asset: Address,
  method: typeof legacyRoute | typeof stored,
): Promise<Option<Path>> {
  const result = await rpc.batch("structural", [call(target, method, asset)]);
  if (result.kind === "error") return none();
  const [[{ protocol, tokens, fees, v4 }]] = result.value;
  const parsed = (method === stored ? legacyPath : path).safeParse(
    protocol === 0 && !tokens.length && !fees.length
      ? { kind: "v4", pools: v4 }
      : protocol === 1 && !v4.length
        ? { kind: "v3", tokens, fees }
        : null,
  );
  return parsed.success ? some(parsed.data) : none();
}

/** One inaccessible pool leaves just its holdings unpriced. No quotes,
 * registration, caller-chosen addresses or launch-window lookups. */
export async function basketPrices(
  rpc: RouteRpc,
  holdings: readonly HeldAsset[],
  indexedFactory: Option<Address>,
  deadline: number,
): Promise<BasketPrice[]> {
  const results: BasketPrice[] = [];
  const prices = new Map<string, Option<Ratio>>();
  for (const item of holdings) {
    const key = (item.version === 5 ? item.factory : item.vault) + item.asset;
    const cached = prices.get(key);
    if (!cached && Date.now() >= deadline) continue;
    const result =
      cached ?? (await price(rpc, item, indexedFactory.kind === "some" && item.factory === indexedFactory.value));
    prices.set(key, result);
    if (result.kind === "some") results.push({ ...item, ...result.value });
  }
  return results;
}
