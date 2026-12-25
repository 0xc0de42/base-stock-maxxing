import { AbiCoder, Contract, id } from "ethers";
import { ERC20_ABI } from "./abi";
import type { LiveBackend } from "./backend";
import type { Address, BlockRef, LiveSnapshot, PoolKey } from "./types";
import {
  bridgeSpot,
  MARKET_BRIDGE_FEES,
  type SpotRatio,
  poolIdOf,
  readV4SpotStates,
  registeredLaunchSpot,
} from "./valuation";
import { assessConstituent } from "./venues/constituent";

export interface MarketStats {
  price?: number;
  supplyValue?: number;
  change?: number;
  volume?: number;
  fromBlock?: number;
  changes?: Array<number | null>;
  blockNumber?: number;
  blockHash?: string;
  missingContract?: boolean;
  error?: string;
}

const v3Swap = id("Swap(address,address,int256,int256,uint160,uint128,int24)");
const v4Swap = id("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");
const coder = AbiCoder.defaultAbiCoder();
const windows = new WeakMap<
  LiveBackend,
  { hash: string; starts: Map<number, Promise<BlockRef>>; blocks: Map<number, Promise<BlockRef>> }
>();

const bridges = new WeakMap<LiveBackend, Map<string, Promise<SpotRatio | undefined>>>();
function marketBridge(backend: LiveBackend, output: Address, block: BlockRef) {
  let cache = bridges.get(backend);
  if (!cache) {
    cache = new Map();
    bridges.set(backend, cache);
  }
  const key = block.hash + ":" + output.toLowerCase();
  let ratio = cache.get(key);
  if (!ratio) {
    ratio = bridgeSpot(backend.provider, backend.manifest.settlementToken, output, block, MARKET_BRIDGE_FEES);
    cache.set(key, ratio);
    ratio.catch(() => cache.delete(key));
    if (cache.size > 512) cache.delete(cache.keys().next().value!);
  }
  return ratio;
}

// Scope the observation period to this deployment, up to the last 24 hours.
// Forks may mine irregularly, so use timestamps rather than a blocks-per-day constant.
function observationStart(backend: LiveBackend, head: BlockRef, seconds: number) {
  let window = windows.get(backend);
  if (window?.hash !== head.hash) {
    window = { hash: head.hash, starts: new Map(), blocks: new Map() };
    windows.set(backend, window);
  }
  const cached = window.starts.get(seconds);
  if (cached) return cached;
  const blocks = window.blocks;
  const read = (height: number) => {
    let pending = blocks.get(height);
    if (!pending) {
      pending = backend.provider.getBlock(height).then((b) => {
        if (!b?.hash) throw new Error("Historical block unavailable");
        return { number: b.number, hash: b.hash, timestamp: b.timestamp };
      });
      blocks.set(height, pending);
      pending.catch(() => blocks.delete(height));
    }
    return pending;
  };
  const start = (async () => {
    let low = await read(backend.manifest.deploymentBlock ?? 0);
    let high = head.number;
    const cutoff = head.timestamp - seconds;
    while (low.timestamp < cutoff && high - low.number > 1) {
      const mid = await read(Math.floor((high + low.number) / 2));
      if (mid.timestamp <= cutoff) low = mid;
      else high = mid.number;
    }
    return low;
  })();
  window.starts.set(seconds, start);
  start.catch(() => window.starts.delete(seconds));
  return start;
}

async function volumeInTokens(
  backend: LiveBackend,
  token: Address,
  key: PoolKey | undefined,
  legacy: Address | undefined,
  start: number,
  end: number,
) {
  const address = legacy ?? backend.manifest.native.poolManager ?? backend.manifest.native.manager;
  const topics = legacy ? [v3Swap] : [v4Swap, poolIdOf(key!)];
  const token0 =
    key?.currency0 ??
    (await new Contract(legacy!, ["function token0() view returns(address)"], backend.provider).token0({
      blockTag: end,
    }));
  const side = token0.toLowerCase() === token.toLowerCase() ? 0 : 1;
  let volume = 0n;
  for (let fromBlock = start; fromBlock <= end; fromBlock += 10000) {
    const logs = await backend.provider.getLogs({
      address,
      topics,
      fromBlock,
      toBlock: Math.min(end, fromBlock + 9999),
    });
    for (const log of logs) {
      const amount = BigInt(coder.decode(["int256", "int256"], log.data)[side]);
      volume += amount < 0n ? -amount : amount;
    }
  }
  return volume;
}

/** Pool marks and token turnover, valued in settlement units at the displayed block. */
export async function readMarketStats(
  backend: LiveBackend,
  snapshot: LiveSnapshot,
  token: Address,
): Promise<MarketStats> {
  const { provider, manifest } = backend;
  const head = snapshot.block;
  const market = snapshot.markets.find((m) => m.token.address.toLowerCase() === token.toLowerCase());
  if (!market && (await provider.getCode(token, head.number)) === "0x") return { missingContract: true };
  const pool = market
    ? { pricingPool: market.pool, legacyPool: undefined, decimals: market.token.decimals }
    : await assessConstituent(provider, manifest, token, head, [], backend.deployments);
  const { pricingPool, legacyPool, decimals } = pool;
  if (!pricingPool && !legacyPool) return {};
  const priceAt = async (at: BlockRef) => {
    const manager = manifest.native.poolManager ?? manifest.native.manager;
    const states = pricingPool ? await readV4SpotStates(provider, manager, [pricingPool], at) : new Map();
    const ratio = await registeredLaunchSpot(
      provider,
      snapshot.quote.address,
      token,
      at,
      legacyPool,
      pricingPool,
      states,
      (output) => marketBridge(backend, output, at),
    );
    if (!ratio) return undefined;
    return (Number(ratio.denominator) / Number(ratio.numerator)) * 10 ** (decimals - snapshot.quote.decimals);
  };
  const price = await priceAt(head);
  if (price === undefined || !Number.isFinite(price) || price <= 0) return {};
  const erc = new Contract(token, ERC20_ABI, provider);
  const supply = market?.maxSupply ?? (await erc.totalSupply({ blockTag: head.number }).catch(() => undefined));
  const stats: MarketStats = {
    price,
    supplyValue: supply === undefined ? undefined : (Number(supply) / 10 ** decimals) * price,
  };
  const hours = [1, 4, 12, 24];
  const starts = await Promise.all(hours.map((h) => observationStart(backend, head, h * 3600).catch(() => undefined)));
  const prices = new Map<number, Promise<number | undefined>>();
  const previousPrices = await Promise.all(
    starts.map((start) => {
      if (!start) return undefined;
      let read = prices.get(start.number);
      if (!read) {
        read = priceAt(start).catch(() => undefined);
        prices.set(start.number, read);
      }
      return read;
    }),
  );
  stats.changes = previousPrices.map((previous, i) =>
    previous && starts[i]!.timestamp <= head.timestamp - hours[i] * 3600 ? (price / previous - 1) * 100 : null,
  );
  const start = starts[3];
  if (start) {
    stats.fromBlock = start.number;
    const previous = previousPrices[3];
    const volume = await volumeInTokens(backend, token, pricingPool, legacyPool, start.number + 1, head.number).catch(
      () => undefined,
    );
    if (previous && Number.isFinite(previous)) stats.change = (price / previous - 1) * 100;
    if (volume !== undefined) stats.volume = (Number(volume) / 10 ** decimals) * price;
  }
  if ((await provider.getBlock(head.number))?.hash !== head.hash) throw new Error("Market snapshot changed");
  stats.blockNumber = head.number;
  stats.blockHash = head.hash;
  return stats;
}
