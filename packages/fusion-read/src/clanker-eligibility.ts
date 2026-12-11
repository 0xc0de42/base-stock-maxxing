import { AbiCoder, Contract, ZeroAddress, ZeroHash, type AbstractProvider } from "ethers";
import { ERC20_ABI, EXECUTOR_ABI, FACTORY_ABI, VAULT_ABI } from "./nativeAbi";
import type { Address, BlockRef, DeploymentManifest, PoolKey } from "./types";
import { asAddress, errorMessage, sameAddress } from "./readAddress";
import { BASE_POOL_MANAGER, poolIdOf, readV4SpotStates } from "./spot";
const baseRoute = { v3Factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD" };
import { BASE_CLANKER_DEPLOYMENTS, type ClankerVersion } from "./clanker-deployments";
import type { LaunchHints } from "./launchHints";
import nativeAbi from "./clanker-route-abis";

const ADAPTER = ["function nativeFactory() view returns(address)", "function nativeHook() view returns(address)", "function poolManager() view returns(address)"];
const BASE_FACTORY = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
const BASE_HOOK = "0x5E320eA6278107968C119942E57d876c5F922AcC";

// Base deployments: https://github.com/clanker-devco/DOCS/blob/main/references/deployed-contracts.md
// Getter and locker tuple: clanker-devco/v4-contracts@b004c2ed, base_mainnet_abis.
const BASE_V4_FACTORY = "0xE85A59c628F7d27878ACeB4bf3b35733630083a9";
const V4_FACTORY_ABI = ["function deploymentInfoForToken(address) view returns(address token,address hook,address locker)"];
const V4_LOCKER_ABI = [
  "function factory() view returns(address)",
  "function tokenRewards(address) view returns(tuple(address token,tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,uint256 positionId,uint256 numPositions,uint16[] rewardBps,address[] rewardAdmins,address[] rewardRecipients))",
];

async function nativeV5Pool(provider: AbstractProvider, manifest: DeploymentManifest, token: Address, block: BlockRef, manager: string) {
  const at = { blockTag: block.number };
  const adapter = new Contract(manifest.contracts.adapter, ADAPTER, provider);
  const [factoryAddress, hooks] = await Promise.all([adapter.nativeFactory(at), adapter.nativeHook(at)]);
  if ((manifest.chainId === 8453 || sameAddress(manager, BASE_POOL_MANAGER)) &&
    (!sameAddress(manager, BASE_POOL_MANAGER) || !sameAddress(factoryAddress, BASE_FACTORY) || !sameAddress(hooks, BASE_HOOK))) {
    throw new Error("Unexpected Base V5 deployment");
  }
  const factory = new Contract(factoryAddress, nativeAbi.factory, provider), hook = new Contract(hooks, nativeAbi.hook, provider);
  if (!await factory.isLaunchToken(token, at)) return null;
  const erc = new Contract(token, ["function factory() view returns(address)"], provider);
  const [issuer, rights, boundHook, factoryManager, hookFactory, hookManager] = await Promise.all([
    erc.factory(at), factory.creatorRights(token, at), factory.hook(at), factory.poolManager(at), hook.factory(at), hook.poolManager(at)
  ]);
  if (!sameAddress(issuer, factoryAddress) || rights.poolId === ZeroHash || !sameAddress(boundHook, hooks) ||
    !sameAddress(factoryManager, manager) || !sameAddress(hookFactory, factoryAddress) || !sameAddress(hookManager, manager)) {
    throw new Error("Inconsistent Clanker V5 token, factory or hook binding");
  }
  const config = await hook.poolConfig(rights.poolId, at);
  const quote = asAddress(config.quoteToken);
  if (!config.initialized || !sameAddress(config.token, token) || config.tokenIsCurrency0 !== (BigInt(token) < BigInt(quote))) {
    throw new Error("Inconsistent Clanker V5 launch pool registration");
  }
  return { factory, quote, hooks: asAddress(hooks), poolId: String(rights.poolId) };
}

// The canonical registry establishes membership independently of a usable settlement route.
async function registeredV4Pool(provider: AbstractProvider, token: Address, block: BlockRef) {
  const at = { blockTag: block.number };
  const registry = new Contract(BASE_V4_FACTORY, V4_FACTORY_ABI, provider);
  const registration = await registry.deploymentInfoForToken(token, at);
  if ([registration.token, registration.hook, registration.locker].every(value => value === ZeroAddress)) return null;
  if (!sameAddress(registration.token, token) || registration.hook === ZeroAddress || registration.locker === ZeroAddress)
    throw new Error("No verified Fusion, Clanker V5 or Clanker V4 registration for this token");
  return async () => {
    const locker = new Contract(registration.locker, V4_LOCKER_ABI, provider);
    const [owner, rewards] = await Promise.all([locker.factory(at), locker.tokenRewards(token, at)]);
    const key = rewards.poolKey;
    if (!sameAddress(owner, BASE_V4_FACTORY) || !sameAddress(rewards.token, token) || !rewards.positionId ||
      !sameAddress(key.hooks, registration.hook)) throw new Error("Inconsistent Clanker V4 locker or pool registration");
    if (!sameAddress(key.currency0, token) && !sameAddress(key.currency1, token))
      throw new Error("Clanker V4 locker pool does not contain the registered token");
    return { currency0: key.currency0, currency1: key.currency1, hooks: key.hooks, fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) };
  };
}

const LEGACY_REGISTRY = ["function deploymentInfoForToken(address) view returns(address token,uint256 positionId,address locker)"];
const BASE_POSITION_MANAGER = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
const POSITIONS = ["function positions(uint256) view returns(uint96,address,address token0,address token1,uint24 fee,int24,int24,uint128,uint256,uint256,uint128,uint128)"];

// V2, V3 (including presales), and V3.1 register each launch's Uniswap V3 position.
// V0 and V1 instead emitted the token and position ID as the first two data words of TokenCreated.
async function legacyRegistration(provider: AbstractProvider, token: Address, block: BlockRef, hints: LaunchHints) {
  const registries = BASE_CLANKER_DEPLOYMENTS.filter(d => d.version === "v2" || d.version === "v3" || d.version === "v3.1");
  const entries = await Promise.all(registries.map(async d => {
    const registration = await new Contract(d.factory, LEGACY_REGISTRY, provider).deploymentInfoForToken(token, { blockTag: block.number });
    return sameAddress(registration.token, token) ? { version: d.version, positionId: BigInt(registration.positionId) } : null;
  }));
  const registered = entries.find(entry => entry !== null);
  if (registered) return registered;

  const hint = await hints.lookup(token);
  const deployment = BASE_CLANKER_DEPLOYMENTS.find(d => (d.version === "v0" || d.version === "v1") && d.factory === hint?.factory);
  if (deployment && hint?.txHash) {
    const receipt = await provider.getTransactionReceipt(hint.txHash);
    if (receipt?.status === 1 && receipt.hash === hint.txHash && receipt.blockNumber <= block.number &&
      (await provider.getBlock(receipt.blockNumber))?.hash === receipt.blockHash) {
      for (const log of receipt.logs) {
        if (!sameAddress(log.address, deployment.factory) || log.topics[0] !== deployment.tokenCreatedTopic) continue;
        const [created, positionId] = AbiCoder.defaultAbiCoder().decode(["address", "uint256"], log.data);
        if (sameAddress(created, token)) return { version: deployment.version, positionId: BigInt(positionId) };
      }
    }
  }
  hints.forget(token);
  throw new Error("No verified Base Clanker launch registration for this token");
}

async function legacyPositionPool(provider: AbstractProvider, token: Address, positionId: bigint, block: BlockRef) {
  const at = { blockTag: block.number };
  const position = await new Contract(BASE_POSITION_MANAGER, POSITIONS, provider).positions(positionId, at);
  if (!sameAddress(position.token0, token) && !sameAddress(position.token1, token))
    throw new Error("Clanker position does not contain the registered token");
  const registry = new Contract(baseRoute.v3Factory, ["function getPool(address,address,uint24) view returns(address)"], provider);
  const pool = await registry.getPool(position.token0, position.token1, position.fee, at);
  if (pool === ZeroAddress) throw new Error("No pool for the registered Clanker position");
  return asAddress(pool);
}

export interface ConstituentEligibility {
  token: Address;
  decimals: number;
  source: "fusion" | `clanker-${ClankerVersion}`;
  legacyPool?: Address;
  pricingPool?: PoolKey;
  vault?: Address;
  /** Null means in-kind only. Exact token movement still requires funded transaction simulation. */
  route: PoolKey[] | null;
  routeReason?: string;
}

/** Reads the exact selected address at one block. Omit route to inspect the configured path or its registered direct pool.
 * An explicit route (including an empty one) assesses the actual draft without substituting another path. */
export async function assessClankerConstituent(provider: AbstractProvider, manifest: DeploymentManifest, rawToken: Address,
  block: BlockRef, route: PoolKey[] | undefined, hints: LaunchHints): Promise<ConstituentEligibility> {
  const token = asAddress(rawToken), at = { blockTag: block.number };
  if (manifest.venue !== "clanker" || ![31337, 8453].includes(manifest.chainId) ||
    (await provider.getNetwork()).chainId !== BigInt(manifest.chainId)) throw new Error("Wrong Clanker deployment or chain");
  const fusion = new Contract(manifest.contracts.factory, FACTORY_ABI, provider);
  const executor = new Contract(manifest.contracts.executor, EXECUTOR_ABI, provider);
  const adapter = new Contract(manifest.contracts.adapter, ADAPTER, provider);
  if (await provider.getCode(token, block.number) === "0x") throw new Error(`No token code at ${token} in block ${block.number}`);
  const decimals = Number(await new Contract(token, ERC20_ABI, provider).decimals(at));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`Unsupported token decimals at ${token}: ${decimals}`);
  const [vaultAddress, boundAdapter, boundExecutor, quote, manager, adapterManager] = await Promise.all([
    fusion.vaultOf(token, at), fusion.launchAdapter(at), fusion.executor(at), fusion.settlementToken(at), executor.manager(at), adapter.poolManager(at)
  ]);
  if (!sameAddress(boundAdapter, manifest.contracts.adapter) || !sameAddress(boundExecutor, manifest.contracts.executor) ||
    !sameAddress(quote, manifest.settlementToken) || !sameAddress(manager, adapterManager)) throw new Error("Fusion deployment wiring mismatch");

  let result: ConstituentEligibility;
  let discoverPool: (() => Promise<PoolKey>) | undefined;
  let poolError: string | undefined;
  if (vaultAddress !== ZeroAddress) {
    const vault = new Contract(vaultAddress, VAULT_ABI, provider);
    const [registered, share, owner, funded] = await Promise.all([
      fusion.isVault(vaultAddress, at), vault.token(at), vault.factory(at), vault.funded(at)
    ]);
    if (!registered || !funded || !sameAddress(share, token) || !sameAddress(owner, manifest.contracts.factory)) {
      throw new Error("Invalid Fusion token-to-vault registration");
    }
    result = { token, decimals, source: "fusion", vault: asAddress(vaultAddress), route: null };
    discoverPool = async () => {
      const p = await vault.pool(at);
      return { currency0: p.currency0, currency1: p.currency1, hooks: p.hooks, tickSpacing: Number(p.tickSpacing), fee: Number(p.fee) };
    };
  } else {
    const pool = await nativeV5Pool(provider, manifest, token, block, manager);
    if (pool) {
      result = { token, decimals, source: "clanker-v5", route: null };
      discoverPool = async () => {
        const [currency0, currency1] = BigInt(token) < BigInt(pool.quote) ? [token, pool.quote] : [pool.quote, token];
        const key = { currency0, currency1, hooks: pool.hooks, fee: 0, tickSpacing: Number(await pool.factory.tickSpacing(at)) };
        if (poolIdOf(key) !== pool.poolId) throw new Error("Current spacing does not match the registered pool");
        return key;
      };
    } else {
      if (!sameAddress(manager, BASE_POOL_MANAGER)) throw new Error("Neither a registered Fusion token nor a Clanker V5 launch on this deployment");
      const v4Pool = await registeredV4Pool(provider, token, block);
      if (v4Pool) {
        discoverPool = v4Pool;
        result = { token, decimals, source: "clanker-v4", route: null };
      } else {
        const registration = await legacyRegistration(provider, token, block, hints);
        result = { token, decimals, source: `clanker-${registration.version}`, route: null };
        try {
          result.legacyPool = await legacyPositionPool(provider, token, registration.positionId, block);
        } catch (error) { poolError = errorMessage(error); }
      }
    }
  }
  if (discoverPool && result.source !== "fusion") {
    try { result.pricingPool = await discoverPool(); }
    catch (error) { poolError = errorMessage(error); }
  }
  try {
    const configured = manifest.assets?.find(asset => sameAddress(asset.address, token))?.routes;
    let candidate = route ?? (configured?.length ? configured : undefined);
    if (!candidate) {
      const key = result.pricingPool ?? (result.source === "fusion" ? await discoverPool?.() : undefined);
      if (!key || (!sameAddress(key.currency0, quote) && !sameAddress(key.currency1, quote)))
        throw new Error(poolError ?? "Clanker pool requires a reviewed route to the settlement token");
      candidate = [key];
    }
    if (!candidate.length) throw new Error("No settlement swap route supplied");
    await executor.validateRoute(candidate, quote, token, at);
    const states = await readV4SpotStates(provider, manager, candidate, block);
    if (candidate.some(p => !states.get(poolIdOf(p)))) throw new Error("Route has an uninitialized pool or no active liquidity");
    result.route = candidate;
  } catch (error) {
    result.routeReason = errorMessage(error);
  }
  if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new Error("Eligibility snapshot was reorganized");
  return result;
}
