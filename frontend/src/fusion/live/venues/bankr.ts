import { Contract, getAddress, Interface, ZeroAddress } from "ethers";
import { ERC20_ABI, VAULT_ABI } from "../abi";
import type { Address, BlockRef, HolderRewards, NativeLaunchPlan, ReadinessIssue, TokenMeta, VenueAdapter, VenueContext } from "../types";
import { sameAddress } from "../units";
import { poolIdOf } from "../valuation";
import { bankrRequire, readBankrNativePool, verifyBankrDeployment } from "./bankr-routes";
import published from "./bankr-published.json";
export { resolveBankrAssetRoute } from "./bankr-routes";

async function blockAt(context: VenueContext, supplied?: BlockRef): Promise<BlockRef> {
  const expected = supplied ?? context.block;
  const block = await context.provider.getBlock(expected?.number ?? "latest");
  bankrRequire(block?.hash && (!expected || block.hash === expected.hash), "Bankr read snapshot changed; refresh and retry");
  return { number: block.number, hash: block.hash, timestamp: block.timestamp };
}
async function unchanged(context: VenueContext, block: BlockRef) {
  bankrRequire((await context.provider.getBlock(block.number))?.hash === block.hash, "Bankr read snapshot was reorganized");
}

async function holderState(context: VenueContext, token: Address, supplied?: BlockRef) {
  const block = await blockAt(context, supplied), b = await verifyBankrDeployment(context.provider, context.manifest, block);
  const [vaultAddress, market, native] = await Promise.all([
    b.fusion.vaultOf(token, b.at), b.adapter.markets(token, b.at), readBankrNativePool(context.provider, context.manifest, token, block, b),
  ]);
  bankrRequire(vaultAddress !== ZeroAddress && native && sameAddress(market.vault, vaultAddress)
    && sameAddress(market.quote, context.manifest.settlementToken) && market.poolId === native.poolId
    && sameAddress(native.launcher, context.manifest.contracts.adapter), "Token is not a registered market of this Fusion Bankr deployment");
  const vault = new Contract(vaultAddress, VAULT_ABI, context.provider);
  const [registered, share, factory, funded, pool, deployerAddress, tokenRewardHook] = await Promise.all([
    b.fusion.isVault(vaultAddress, b.at), vault.token(b.at), vault.factory(b.at), vault.funded(b.at), vault.pool(b.at),
    b.native.holderRewardsDeployer(b.at),
    new Contract(token, ["function rewardHook() view returns(address)"], context.provider).rewardHook(b.at),
  ]);
  bankrRequire(registered && funded && sameAddress(share, token) && sameAddress(factory, context.manifest.contracts.factory)
    && poolIdOf({ currency0: pool.currency0, currency1: pool.currency1, fee: Number(pool.fee), tickSpacing: Number(pool.tickSpacing), hooks: pool.hooks }) === native.poolId,
  "Fusion vault and native Bankr market bindings differ");
  bankrRequire(deployerAddress !== ZeroAddress && await context.provider.getCode(deployerAddress, block.number) !== "0x", "Bankr reward deployer is unavailable");
  const deployer = new Contract(deployerAddress, published.deployer, context.provider);
  const [deployerFactory, trackerAddress] = await Promise.all([deployer.factory(b.at), deployer.distributorOfToken(token, b.at)]);
  bankrRequire(sameAddress(deployerFactory, b.nativeFactory), "Bankr reward deployer belongs to a different factory");
  bankrRequire(sameAddress(tokenRewardHook, trackerAddress), "Bankr token reward hook differs from the registered distributor");
  if (trackerAddress === ZeroAddress) {
    await unchanged(context, block);
    return { tracker: ZeroAddress as Address, rewards: [] as HolderRewards["rewards"], eligible: false, excluded: false,
      openClaimable: 0n, past: [] as Array<{ epoch: bigint; amount: bigint }>, warnings: [
        { code: "HOLDER_REWARDS_UNAVAILABLE", message: "The native factory has no holder reward distributor registered for this token." }], block };
  }
  bankrRequire(await context.provider.getCode(trackerAddress, block.number) !== "0x", "Bankr reward distributor has no code");
  const tracker = new Contract(trackerAddress, published.holder, context.provider);
  const [boundToken, id, quote, ledger, excluded, managerExcluded, vaultExcluded, held, epoch] = await Promise.all([
    tracker.token(b.at), tracker.poolId(b.at), tracker.quote(b.at), tracker.feeLedger(b.at), tracker.rewardExcluded(context.account, b.at),
    tracker.rewardExcluded(b.manager, b.at), tracker.rewardExcluded(vaultAddress, b.at),
    new Contract(token, ERC20_ABI, context.provider).balanceOf(context.account, b.at), tracker.bnkrEpoch(b.at),
  ]);
  bankrRequire(sameAddress(boundToken, token) && id === native.poolId && sameAddress(quote, native.quote)
    && sameAddress(ledger, b.ledger) && managerExcluded && vaultExcluded, "Bankr holder reward bindings or Fusion inventory exclusions changed");
  bankrRequire(epoch[0] >= 0n && epoch[0] <= 4n, "Unexpected Bankr reward epoch count");
  const legs = await Promise.all([0, 1, 2].map(async leg => {
    const [asset, amount] = await Promise.all([tracker.assetOf(leg, b.at), tracker.earned(leg, context.account, b.at)]);
    if (leg === 0) bankrRequire(sameAddress(asset, token), "Bankr token reward asset changed");
    if (leg === 1) bankrRequire(sameAddress(asset, quote), "Bankr quote reward asset changed");
    bankrRequire(asset !== ZeroAddress || amount === 0n, "Bankr reward amount has no payout asset");
    return { asset: String(asset), amount: BigInt(amount) };
  }));
  const past = await Promise.all(Array.from({ length: Number(epoch[0]) }, async (_, i) => {
    const value = await tracker.pastBnkr(i, context.account, b.at);
    bankrRequire(value[0] !== ZeroAddress || value[2] === 0n, "Closed Bankr reward epoch has no payout token");
    return { epoch: BigInt(i), asset: String(value[0]), amount: BigInt(value[2]) };
  }));
  const warnings: ReadinessIssue[] = [];
  if (excluded) warnings.push({ code: "HOLDER_EXCLUDED", message: "This wallet is excluded from current native holder streams. Previously earned closed-epoch rewards remain claimable." });
  if (excluded && legs.some(l => l.amount > 0n)) warnings.push({ code: "DRAINING_REWARD_EPOCH", message: "Recorded rewards in the current draining epoch become claimable only after the epoch closes." });
  if (past.some(p => p.amount > 0n)) warnings.push({ code: "PAST_BNKR_EPOCHS", message: "Closed reward epochs use their original payout token and are claimed one transaction at a time." });
  const amounts = new Map<string, { address: Address; amount: bigint }>();
  for (const item of [...(excluded ? [] : legs), ...past]) {
    if (item.asset === ZeroAddress || item.amount === 0n) continue;
    const address = getAddress(item.asset) as Address, previous = amounts.get(address.toLowerCase());
    amounts.set(address.toLowerCase(), { address, amount: (previous?.amount ?? 0n) + item.amount });
  }
  const rewards = await Promise.all([...amounts.values()].map(async ({ address, amount }) => {
    bankrRequire(await context.provider.getCode(address, block.number) !== "0x", "Bankr payout asset has no code");
    const asset = new Contract(address, ERC20_ABI, context.provider);
    const [decimals, symbol, name] = await Promise.all([asset.decimals(b.at), asset.symbol(b.at).catch(() => "TOKEN"), asset.name(b.at).catch(() => "Reward token")]);
    bankrRequire(Number.isInteger(Number(decimals)) && Number(decimals) <= 18, "Unsupported Bankr payout token decimals");
    return { token: { address, decimals: Number(decimals), symbol: String(symbol).slice(0, 80), name: String(name).slice(0, 200) } as TokenMeta, amount };
  }));
  await unchanged(context, block);
  return { tracker: getAddress(trackerAddress) as Address, rewards, eligible: !excluded && held > 0n, excluded: Boolean(excluded),
    openClaimable: excluded ? 0n : legs.reduce((sum, l) => sum + l.amount, 0n), past, warnings, block };
}

export const bankrVenue: VenueAdapter = {
  venue: "bankr",
  async prepareLaunch(): Promise<NativeLaunchPlan> {
    throw Object.assign(new Error("Native Fusion launches support Clanker only. Existing Bankr positions remain accessible."), { code: "UNSUPPORTED_LAUNCH_VENUE" });
  },
  async readRewards(context, token, block): Promise<HolderRewards> {
    const state = await holderState(context, token, block);
    return { tracker: state.tracker, rewards: state.rewards, eligible: state.eligible, excluded: state.excluded, warnings: state.warnings };
  },
  async rewardClaim(context, token) {
    const state = await holderState(context, token), iface = new Interface(published.holder);
    const past = state.past.find(p => p.amount > 0n);
    if (past) return { to: state.tracker, value: 0n, gasLimit: 1_750_000n,
      data: iface.encodeFunctionData("claimPastBnkr", [context.account, past.epoch]) as `0x${string}` };
    bankrRequire(!state.excluded && state.openClaimable > 0n, "No payable native Bankr holder rewards are available");
    // claim() pays msg.sender. This is a direct wallet transaction; the caller is
    // rebound and the full call is freshly simulated by the common backend.
    return { to: state.tracker, value: 0n, gasLimit: 2_450_000n, data: iface.encodeFunctionData("claim") as `0x${string}` };
  },
};
