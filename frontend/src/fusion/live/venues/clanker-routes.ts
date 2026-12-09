import { Contract, getAddress, ZeroAddress, ZeroHash, type AbstractProvider } from "ethers";
import type { Address, DeploymentManifest, PoolKey } from "../types";
import { poolIdOf, readV4SpotStates } from "../valuation";
import nativeAbi from "./clanker-route-abis.json";

// Minimal ABI subset copied from the compiled, verified ClankerV5Spec interfaces.
const ADAPTER = ["function nativeFactory() view returns(address)", "function nativeHook() view returns(address)", "function poolManager() view returns(address)"];
const FUSION_FACTORY = ["function launchAdapter() view returns(address)", "function executor() view returns(address)", "function settlementToken() view returns(address)"];
const EXECUTOR = ["function manager() view returns(address)", "function validateRoute((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)[] route,address input,address output) view"];
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const BASE = { factory: "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0", hook: "0x5E320eA6278107968C119942E57d876c5F922AcC", manager: "0x498581fF718922c3f8e6A244956aF099B2652b2b" };

/**
 * Read-only, verified direct route for native v5 catalog tokens. Index fields
 * never supply a pool. Historical spacing changes and other quote assets return
 * null; reviewed configured multi-hop routes remain an independent fallback.
 */
export async function resolveClankerAssetRoute(provider: AbstractProvider, manifest: DeploymentManifest, rawToken: Address): Promise<PoolKey[] | null> {
  try {
    if (manifest.venue !== "clanker" || ![8453, 31337].includes(manifest.chainId)) return null;
    if ((await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) return null;
    const token = getAddress(rawToken) as Address, quote = getAddress(manifest.settlementToken) as Address;
    if (token === ZeroAddress) return null;
    if (token === quote) return [];
    const block = await provider.getBlock("latest"); if (!block?.hash) return null;
    const at = { blockTag: block.number };
    if (await provider.getCode(token, block.number) === "0x") return null;
    const fusion = new Contract(manifest.contracts.factory, FUSION_FACTORY, provider);
    const [boundAdapter, boundExecutor, boundQuote] = await Promise.all([fusion.launchAdapter(at), fusion.executor(at), fusion.settlementToken(at)]);
    if (!same(boundAdapter, manifest.contracts.adapter) || !same(boundExecutor, manifest.contracts.executor) || !same(boundQuote, quote)) return null;
    const adapter = new Contract(boundAdapter, ADAPTER, provider), executor = new Contract(boundExecutor, EXECUTOR, provider);
    const [factoryAddress, hookAddress, managerAddress, executionManager] = await Promise.all([
      adapter.nativeFactory(at), adapter.nativeHook(at), adapter.poolManager(at), executor.manager(at),
    ]);
    if (!same(managerAddress, executionManager)) return null;
    if (manifest.chainId === 8453 && (!same(factoryAddress, BASE.factory) || !same(hookAddress, BASE.hook) || !same(managerAddress, BASE.manager))) return null;
    const factory = new Contract(factoryAddress, nativeAbi.factory, provider), hook = new Contract(hookAddress, nativeAbi.hook, provider);
    if (!await factory.isLaunchToken(token, at)) return null;
    const share = new Contract(token, ["function factory() view returns(address)"], provider);
    const [tokenFactory, rights, spacing, factoryHook, factoryManager, hookFactory, hookManager] = await Promise.all([
      share.factory(at), factory.creatorRights(token, at), factory.tickSpacing(at), factory.hook(at), factory.poolManager(at),
      hook.factory(at), hook.poolManager(at),
    ]);
    if (!same(tokenFactory, factoryAddress) || rights.poolId === ZeroHash || !same(factoryHook, hookAddress) ||
      !same(factoryManager, managerAddress) || !same(hookFactory, factoryAddress) || !same(hookManager, managerAddress)) return null;
    const config = await hook.poolConfig(rights.poolId, at);
    if (!config.initialized || !same(config.token, token) || !same(config.quoteToken, quote) || config.tokenIsCurrency0 !== (BigInt(token) < BigInt(quote))) return null;
    const tickSpacing = Number(spacing);
    if (!Number.isInteger(tickSpacing) || tickSpacing < 1 || tickSpacing > 32767) return null;
    const [currency0, currency1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
    const key: PoolKey = { currency0, currency1, fee: 0, tickSpacing, hooks: getAddress(hookAddress) as Address };
    // A mutable current spacing is accepted only when it reproduces the actual
    // registered launch pool id. A mismatch never produces a guessed route.
    const poolId = poolIdOf(key); if (poolId !== rights.poolId) return null;
    await executor.validateRoute([key], quote, token, at);
    const snapshot = { number: block.number, hash: block.hash, timestamp: block.timestamp };
    const state = await readV4SpotStates(provider, managerAddress, [key], snapshot);
    if (!state.get(poolId)) return null;
    const finalBlock = await provider.getBlock(block.number);
    if (finalBlock?.hash !== block.hash) return null;
    return [key];
  } catch {
    // This optional discovery path cannot turn an unavailable/malformed native
    // read into trading permission. The caller can retain in-kind funding.
    return null;
  }
}
