import { AbiCoder, Contract, getAddress, hexlify, Interface, randomBytes, ZeroAddress } from "ethers";
import { LAUNCH_PREPARE_TIMEOUT_MS } from "../../../config/constants";
import type {
  Address,
  BlockRef,
  HolderRewards,
  NativeLaunchPlan,
  TokenMeta,
  VenueAdapter,
  VenueContext,
} from "../types";
import { clankerJson, CLANKER_OPTIONS_TYPE, hydrateClankerPlan } from "./clanker-protocol";
export { resolveClankerAssetRoute } from "./clanker-routes";

const FACTORY = [
  "function vaultOf(address) view returns(address)",
  "function isVault(address) view returns(bool)",
  "function predictVault(address,bytes32) view returns(address)",
];
const ADAPTER = [
  "function nativeFactory() view returns(address)",
  "function nativeHook() view returns(address)",
  "function nativeFeeEscrow() view returns(address)",
  "function poolManager() view returns(address)",
  "function bindings(address) view returns(address vault,address quote,bytes32 poolId)",
  "function predictToken(address,address,(string name,string symbol,string metadataURI,bytes32 salt,uint256 maxSupply,uint256 seedShares,uint256 minCreatorShares,uint256 quoteBudget,uint256 deadline,bytes protocolData)) view returns(address)",
];
const TOKEN = [
  "function factory() view returns(address)",
  "function dividendsEnabled() view returns(bool)",
  "function dividend() view returns(address)",
  "function balanceOf(address) view returns(uint256)",
];
const DIVIDEND = [
  "function owner() view returns(address)",
  "function taxToken() view returns(address)",
  "function quoteToken() view returns(address)",
  "function rewardToken() view returns(address)",
  "function hook() view returns(address)",
  "function feeEscrow() view returns(address)",
  "function poolManager() view returns(address)",
  "function mandatoryExclusion(address) view returns(bool)",
  "function excludedFromDividends(address) view returns(bool)",
  "function minimumDividendHolding() view returns(uint256)",
  "function withdrawableDividendOf(address) view returns(uint256)",
  "function receiverOf(address) view returns(address)",
  "function withdrawDividendsFor(address holder,bool unwrapWrappedNative) returns(bool paid)",
];
const ERC20 = [
  "function symbol() view returns(string)",
  "function name() view returns(string)",
  "function decimals() view returns(uint8)",
];
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function requireBinding(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function blockAt(context: VenueContext, supplied?: BlockRef): Promise<BlockRef> {
  const block = await context.provider.getBlock(supplied?.number ?? context.block?.number ?? "latest");
  requireBinding(block?.hash, "A confirmed block is required for Clanker reads.");
  const expected = supplied ?? context.block;
  requireBinding(!expected || block.hash === expected.hash, "The Clanker read snapshot changed. Refresh and retry.");
  return { number: block.number, hash: block.hash, timestamp: block.timestamp };
}

async function tokenBinding(context: VenueContext, token: Address, block: BlockRef) {
  const at = { blockTag: block.number };
  const factory = new Contract(context.manifest.contracts.factory, FACTORY, context.provider);
  const adapter = new Contract(context.manifest.contracts.adapter, ADAPTER, context.provider);
  const [vault, binding, nativeFactory, hook, escrow, manager] = await Promise.all([
    factory.vaultOf(token, at),
    adapter.bindings(token, at),
    adapter.nativeFactory(at),
    adapter.nativeHook(at),
    adapter.nativeFeeEscrow(at),
    adapter.poolManager(at),
  ]);
  requireBinding(
    vault !== ZeroAddress && same(binding.vault, vault) && same(binding.quote, context.manifest.settlementToken),
    "This token is not bound to the configured Fusion Clanker factory.",
  );
  requireBinding(await factory.isVault(vault, at), "Unknown Fusion vault.");
  const native = new Contract(nativeFactory, ["function isLaunchToken(address) view returns(bool)"], context.provider);
  const share = new Contract(token, TOKEN, context.provider);
  const [registered, tokenFactory] = await Promise.all([native.isLaunchToken(token, at), share.factory(at)]);
  requireBinding(registered && same(tokenFactory, nativeFactory), "Native Clanker token provenance does not match.");
  return { vault, nativeFactory, hook, escrow, manager, share, at };
}

/** Official escrow debt for this unique vault and quote. Holder claims are separate. */
export async function readClankerEscrowRevenue(
  context: VenueContext,
  token: Address,
  supplied?: BlockRef,
): Promise<bigint> {
  const block = await blockAt(context, supplied);
  const b = await tokenBinding(context, token, block);
  const escrow = new Contract(b.escrow, ["function owed(address,address) view returns(uint256)"], context.provider);
  return BigInt(await escrow.owed(b.vault, context.manifest.settlementToken, b.at));
}

async function dividendState(context: VenueContext, token: Address, supplied?: BlockRef) {
  requireBinding(context.manifest.venue === "clanker", "Wrong venue for Clanker dividends.");
  const block = await blockAt(context, supplied);
  const b = await tokenBinding(context, token, block);
  const [enabled, trackerAddress] = await Promise.all([b.share.dividendsEnabled(b.at), b.share.dividend(b.at)]);
  if (!enabled) {
    requireBinding(trackerAddress === ZeroAddress, "Disabled dividends have an unexpected tracker.");
    return {
      block,
      tracker: ZeroAddress as Address,
      rewards: [] as HolderRewards["rewards"],
      eligible: false,
      excluded: false,
      receiver: context.account,
      claimable: 0n,
      disabled: true,
    };
  }
  requireBinding(
    trackerAddress !== ZeroAddress && (await context.provider.getCode(trackerAddress, block.number)) !== "0x",
    "Native dividend tracker is unavailable.",
  );
  const tracker = new Contract(trackerAddress, DIVIDEND, context.provider);
  const [
    owner,
    taxToken,
    quoteToken,
    rewardToken,
    hook,
    escrow,
    manager,
    mandatory,
    inventoryExcluded,
    minimum,
    excluded,
    claimable,
    receiver,
    held,
  ] = await Promise.all([
    tracker.owner(b.at),
    tracker.taxToken(b.at),
    tracker.quoteToken(b.at),
    tracker.rewardToken(b.at),
    tracker.hook(b.at),
    tracker.feeEscrow(b.at),
    tracker.poolManager(b.at),
    tracker.mandatoryExclusion(b.manager, b.at),
    tracker.excludedFromDividends(b.manager, b.at),
    tracker.minimumDividendHolding(b.at),
    tracker.excludedFromDividends(context.account, b.at),
    tracker.withdrawableDividendOf(context.account, b.at),
    tracker.receiverOf(context.account, b.at),
    b.share.balanceOf(context.account, b.at),
  ]);
  requireBinding(
    same(owner, b.nativeFactory) &&
      same(taxToken, token) &&
      same(quoteToken, context.manifest.settlementToken) &&
      same(rewardToken, context.manifest.settlementToken) &&
      same(hook, b.hook) &&
      same(escrow, b.escrow) &&
      same(manager, b.manager) &&
      mandatory &&
      inventoryExcluded,
    "Native dividend bindings or mandatory inventory exclusion changed.",
  );
  const reward = new Contract(rewardToken, ERC20, context.provider);
  const [decimals, symbol, name] = await Promise.all([
    reward.decimals(b.at),
    reward.symbol(b.at).catch(() => "QUOTE"),
    reward.name(b.at).catch(() => "Quote token"),
  ]);
  requireBinding(Number(decimals) <= 18, "Unsupported dividend token decimals.");
  const meta: TokenMeta = { address: getAddress(rewardToken) as Address, decimals: Number(decimals), symbol, name };
  return {
    block,
    tracker: getAddress(trackerAddress) as Address,
    rewards: [{ token: meta, amount: BigInt(claimable) }],
    eligible: !excluded && BigInt(held) > 0n && BigInt(held) >= BigInt(minimum),
    excluded: Boolean(excluded),
    receiver: String(receiver) as Address,
    claimable: BigInt(claimable),
    disabled: false,
  };
}

export class ClankerPreparationError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

async function requestLaunchPlan(
  context: VenueContext,
  draft: Parameters<VenueAdapter["prepareLaunch"]>[1],
  endpoint: string,
) {
  const freshRange = !draft.salt && draft.venueOptions.miningStartNonce === undefined;
  for (let attempt = 1; ; attempt++) {
    const requestDraft = freshRange
      ? {
          ...draft,
          venueOptions: { ...draft.venueOptions, miningStartNonce: BigInt(hexlify(randomBytes(16))).toString() },
        }
      : draft;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LAUNCH_PREPARE_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        signal: controller.signal,
        body: clankerJson({
          creator: context.account,
          expectedFactory: context.manifest.contracts.factory,
          chainId: context.manifest.chainId,
          draft: requestDraft,
        }),
      });
      const value = await response.json();
      if (response.ok) return value.plan;
      if (freshRange && attempt < 3 && value.error?.code === "SALT_SEARCH_EXHAUSTED") continue;
      throw new ClankerPreparationError(
        value.error?.message || "Clanker launch preparation failed.",
        value.error?.code,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

export const clankerVenue = {
  venue: "clanker",
  async prepareLaunch(context, draft, endpoint = "/api/clanker/prepare"): Promise<NativeLaunchPlan> {
    requireBinding(context.manifest.venue === "clanker", "Wrong deployment for Clanker preparation.");
    const rawPlan = await requestLaunchPlan(context, draft, endpoint);
    const plan = hydrateClankerPlan(rawPlan, context.manifest, context.account, draft);
    const snapshot = await context.provider.getBlock(plan.block.number);
    requireBinding(snapshot?.hash === plan.block.hash, "Launch snapshot changed; prepare again.");
    const at = { blockTag: plan.block.number };
    const factory = new Contract(context.manifest.contracts.factory, FACTORY, context.provider);
    const adapter = new Contract(context.manifest.contracts.adapter, ADAPTER, context.provider);
    const [vault, token, nativeFactory] = await Promise.all([
      factory.predictVault(context.account, plan.launchConfig.salt, at),
      adapter.predictToken(plan.predictedVault, context.manifest.settlementToken, plan.launchConfig, at),
      adapter.nativeFactory(at),
    ]);
    requireBinding(
      same(vault, plan.predictedVault) && same(token, plan.predictedToken),
      "Prepared launch identity differs from the deployed contracts.",
    );
    const native = new Contract(nativeFactory, ["function nativeLaunchFee() view returns(uint256)"], context.provider);
    requireBinding(
      BigInt(await native.nativeLaunchFee(at)) === plan.nativeValue,
      "Prepared native launch fee is incorrect.",
    );
    const [options] = AbiCoder.defaultAbiCoder().decode([CLANKER_OPTIONS_TYPE], plan.launchConfig.protocolData);
    requireBinding(
      options.dividendAllocationShare < 100_000_000n,
      "A positive Fusion vault revenue allocation is required.",
    );
    return plan;
  },
  async readRewards(context, token, block?: BlockRef): Promise<HolderRewards> {
    const state = await dividendState(context, token, block);
    const warnings = [];
    if (state.disabled)
      warnings.push({ code: "DIVIDENDS_DISABLED", message: "This native token has no holder dividend allocation." });
    if (state.excluded)
      warnings.push({
        code: "DIVIDEND_EXCLUDED",
        message: "The native dividend tracker excludes this wallet; recorded earnings are not currently withdrawable.",
      });
    if (!same(state.receiver, context.account))
      warnings.push({
        code: "DIVIDEND_REDIRECTED",
        message: "Native dividend administration has set a different recipient. Claims are disabled for this wallet.",
      });
    return {
      tracker: state.tracker,
      rewards: state.rewards,
      eligible: state.eligible,
      excluded: state.excluded,
      warnings,
    };
  },
  async rewardClaim(context, token) {
    const state = await dividendState(context, token);
    requireBinding(
      !state.disabled && !state.excluded && state.claimable > 0n,
      "No payable native holder dividend is available.",
    );
    requireBinding(
      same(state.receiver, context.account),
      "Native dividends are redirected to another receiver; claim refused.",
    );
    return {
      to: state.tracker,
      value: 0n,
      data: new Interface(DIVIDEND).encodeFunctionData("withdrawDividendsFor", [
        context.account,
        false,
      ]) as `0x${string}`,
    };
  },
} satisfies VenueAdapter;
