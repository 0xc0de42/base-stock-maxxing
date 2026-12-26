/** Propose Aerodrome pools for listed stocks that have none yet.
 * BASE_RPC_URL=https://... npm run refresh:stock-pools, then review the diff. */
import { resolve } from "node:path";
import { getAddress, Interface, JsonRpcProvider, parseUnits, ZeroAddress, type AbstractProvider } from "ethers";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import listed from "../../backend/src/catalog/cstockListing.json";
import current from "../../backend/src/catalog/cstockPools.json";
import { stockListingSchema, stockPoolsSchema, type StockListing, type StockPools } from "../../backend/src/catalog/cstockPools";
import { MULTICALL3, multicallAbi } from "../../backend/src/catalog/multicall";
import { replaceJson } from "./replace-json.cts";

/** Below this, a single purchase moves the price too far. */
export const MIN_POOL_USDC = parseUnits("50000", 6);
const STOCK_DECIMALS = 8n;
const abi = new Interface([
  "function getPool(address, address, int24) view returns (address)",
  "function token0() view returns (address)", "function token1() view returns (address)",
  "function tickSpacing() view returns (int24)", "function liquidity() view returns (uint128)",
  "function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)",
]);

export type BaseReader = Pick<AbstractProvider, "getNetwork" | "getBlock" | "call">;
type Failure = { code: "RPC_UNAVAILABLE" | "WRONG_CHAIN" | "BLOCK_REPLACED" | "INVALID_POOLS" };
type Call = [target: string, method: string, args: unknown[]];

/** The current pools, unchanged and in their order, followed by the funded pools of listed stocks that had none. */
export async function proposeStockPools(reader: BaseReader, { stocks }: StockListing,
  existing: StockPools): Promise<Result<StockPools, Failure>> {
  try {
    if ((await reader.getNetwork()).chainId !== BigInt(existing.chainId)) return err({ code: "WRONG_CHAIN" });
    const head = await reader.getBlock("latest");
    if (!head?.hash) return err({ code: "RPC_UNAVAILABLE" });
    // Every call must succeed. A stock left out by a failed read would look like one without a market.
    const read = async (calls: Call[]): Promise<unknown[]> => {
      const data = multicallAbi.encodeFunctionData("aggregate3",
        [calls.map(([target, method, args]) => [target, false, abi.encodeFunctionData(method, args)])]);
      const [entries] = multicallAbi.decodeFunctionResult("aggregate3",
        await reader.call({ to: MULTICALL3, data, blockTag: head.number }));
      return calls.map(([, method], i) => abi.decodeFunctionResult(method, entries[i][1])[0]);
    };
    const { factory, usdc, tickSpacing } = existing;
    const known = new Set(existing.pools.map(entry => entry.address.toLowerCase()));
    const unpaired = stocks.filter(stock => !known.has(stock.address.toLowerCase()));
    const pools = await read(unpaired.map(stock => [factory, "getPool", [usdc, stock.address, tickSpacing]]));
    const candidates = unpaired.map((stock, i) => ({ ...stock, pool: String(pools[i]) })).filter(entry => entry.pool !== ZeroAddress);
    const facts = await read(candidates.flatMap(({ address, pool }): Call[] => [
      [pool, "token0", []], [pool, "token1", []], [pool, "tickSpacing", []], [pool, "liquidity", []],
      [usdc, "balanceOf", [pool]], [address, "decimals", []],
    ]));
    const funded = candidates.filter(({ address }, i) => {
      const [token0, token1, spacing, liquidity, balance, decimals] = facts.slice(i * 6, i * 6 + 6);
      const [first, second] = BigInt(usdc) < BigInt(address) ? [usdc, address] : [address, usdc];
      // The executor's constructor makes the same identity checks. liquidity() is what is in range now.
      return token0 === getAddress(first) && token1 === getAddress(second) && spacing === BigInt(tickSpacing) &&
        decimals === STOCK_DECIMALS && typeof liquidity === "bigint" && liquidity > 0n &&
        typeof balance === "bigint" && balance >= MIN_POOL_USDC;
    });
    if ((await reader.getBlock(head.number))?.hash !== head.hash) return err({ code: "BLOCK_REPLACED" });
    const proposal = stockPoolsSchema.safeParse({ ...existing,
      pools: [...existing.pools, ...funded.map(({ symbol, address, pool }) => ({ symbol, address, pool }))] });
    return proposal.success ? ok(proposal.data) : err({ code: "INVALID_POOLS" });
  } catch {
    return err({ code: "RPC_UNAVAILABLE" });
  }
}

async function main() {
  const endpoint = process.env.BASE_RPC_URL;
  if (!endpoint) throw new Error("BASE_RPC_URL is required.");
  const provider = new JsonRpcProvider(endpoint, 8453, { staticNetwork: false });
  try {
    const existing = stockPoolsSchema.parse(current);
    const result = await proposeStockPools(provider, stockListingSchema.parse(listed), existing);
    if (result.kind === "error") {
      console.error("Kept the existing stock pools", result.error.code);
      process.exitCode = 1;
      return;
    }
    const added = result.value.pools.slice(existing.pools.length);
    if (!added.length) return console.log("No new stock pools.");
    await replaceJson(resolve(__dirname, "../../backend/src/catalog/cstockPools.json"), result.value);
    console.log("Added", added.map(entry => entry.symbol).join(", ") + ". Review the diff, then run export:stock-pools in contracts.");
  } finally { provider.destroy(); }
}

if (require.main === module) void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Refresh failed.");
  process.exitCode = 1;
});
