import { Contract, ZeroAddress, ZeroHash, type AbstractProvider } from "ethers";
import type { Address, BlockRef, PoolKey } from "./types";
import { asAddress, sameAddress } from "./readAddress";
import nativeAbi from "./clanker-route-abis";

export class InvalidRegistration extends Error {}

export const BASE_FACTORY = "0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0";
export const BASE_HOOK = "0x5E320eA6278107968C119942E57d876c5F922AcC";

// Base deployments: https://github.com/clanker-devco/DOCS/blob/main/references/deployed-contracts.md
// Getter and locker tuple: clanker-devco/v4-contracts@b004c2ed, base_mainnet_abis.
const BASE_V4_FACTORY = "0xE85A59c628F7d27878ACeB4bf3b35733630083a9";
const V4_FACTORY_ABI = ["function deploymentInfoForToken(address) view returns(address token,address hook,address locker)"];
const V4_LOCKER_ABI = [
  "function factory() view returns(address)",
  "function tokenRewards(address) view returns(tuple(address token,tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,uint256 positionId,uint256 numPositions,uint16[] rewardBps,address[] rewardAdmins,address[] rewardRecipients))",
];

export async function readNativePool(provider: AbstractProvider, token: Address, block: BlockRef,
  manager: string, factoryAddress: string, hooks: string) {
  const at = { blockTag: block.number };
  const factory = new Contract(factoryAddress, nativeAbi.factory, provider), hook = new Contract(hooks, nativeAbi.hook, provider);
  if (!await factory.isLaunchToken(token, at)) return null;
  const erc = new Contract(token, ["function factory() view returns(address)"], provider);
  const [issuer, rights, boundHook, factoryManager, hookFactory, hookManager] = await Promise.all([
    erc.factory(at), factory.creatorRights(token, at), factory.hook(at), factory.poolManager(at), hook.factory(at), hook.poolManager(at)
  ]);
  if (!sameAddress(issuer, factoryAddress) || rights.poolId === ZeroHash || !sameAddress(boundHook, hooks) ||
    !sameAddress(factoryManager, manager) || !sameAddress(hookFactory, factoryAddress) || !sameAddress(hookManager, manager)) {
    throw new InvalidRegistration("Inconsistent Clanker V5 token, factory or hook binding");
  }
  const config = await hook.poolConfig(rights.poolId, at);
  const quote = asAddress(config.quoteToken);
  if (!config.initialized || !sameAddress(config.token, token) || config.tokenIsCurrency0 !== (BigInt(token) < BigInt(quote))) {
    throw new InvalidRegistration("Inconsistent Clanker V5 launch pool registration");
  }
  return { factory, quote, hooks: asAddress(hooks), poolId: String(rights.poolId) };
}

// The canonical registry establishes membership independently of a usable settlement route.
export async function registeredV4Pool(provider: AbstractProvider, token: Address, block: BlockRef): Promise<(() => Promise<PoolKey>) | null> {
  const at = { blockTag: block.number };
  const registry = new Contract(BASE_V4_FACTORY, V4_FACTORY_ABI, provider);
  const registration = await registry.deploymentInfoForToken(token, at);
  if ([registration.token, registration.hook, registration.locker].every(value => value === ZeroAddress)) return null;
  if (!sameAddress(registration.token, token) || registration.hook === ZeroAddress || registration.locker === ZeroAddress)
    throw new InvalidRegistration("No verified Fusion, Clanker V5 or Clanker V4 registration for this token");
  return async () => {
    const locker = new Contract(registration.locker, V4_LOCKER_ABI, provider);
    const [owner, rewards] = await Promise.all([locker.factory(at), locker.tokenRewards(token, at)]);
    const key = rewards.poolKey;
    if (!sameAddress(owner, BASE_V4_FACTORY) || !sameAddress(rewards.token, token) || !rewards.positionId ||
      !sameAddress(key.hooks, registration.hook)) throw new InvalidRegistration("Inconsistent Clanker V4 locker or pool registration");
    if (!sameAddress(key.currency0, token) && !sameAddress(key.currency1, token))
      throw new InvalidRegistration("Clanker V4 locker pool does not contain the registered token");
    return { currency0: key.currency0, currency1: key.currency1, hooks: key.hooks, fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) };
  };
}

export const LEGACY_REGISTRY = ["function deploymentInfoForToken(address) view returns(address token,uint256 positionId,address locker)"];
export const BASE_POSITION_MANAGER = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
export const POSITIONS = ["function positions(uint256) view returns(uint96,address,address token0,address token1,uint24 fee,int24,int24,uint128,uint256,uint256,uint128,uint128)"];
