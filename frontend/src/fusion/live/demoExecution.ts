import { Contract } from "ethers";
import { ERC20_ABI } from "./abi";
import type { LiveBackend } from "./backend";
import type { DemoPortfolio } from "./demoPopulation";
import { prepareOriginalLaunch, reprepareApprovedLaunch, verifyOriginalLaunch } from "./originalLaunch";
import { runQuickBuy, type QuickBuyProgress } from "./quickBuy";
import type { Address, Progress } from "./types";

async function balanceAt(token: Contract, account: Address, blockTag: number): Promise<bigint> {
  const value: unknown = await token.balanceOf(account, { blockTag });
  if (typeof value !== "bigint") throw new Error("Invalid ERC-20 balance response.");
  return value;
}

interface DemoWallet {
  account: Address;
  backend: LiveBackend;
}

export interface DemoConfirmation {
  symbol: string;
  token: Address;
  vault: Address;
  launch: string;
  swap: string;
  spend: string;
  received: string;
  block: number;
  blockHash: string;
  timestamp: number;
}

/** The caller supplies the wallet backends and progress sink, just as a UI would. */
export async function executeDemoPortfolio(
  slot: DemoPortfolio, creator: DemoWallet, trader: DemoWallet, progress: (event: Progress | QuickBuyProgress) => void,
): Promise<DemoConfirmation> {
  const { form, funding, buyUsdcRaw } = slot;
  let review = await prepareOriginalLaunch(creator.backend, creator.account, form, funding);
  if (review.plan.simulation === "needs-approval") review = await reprepareApprovedLaunch(creator.backend, review, progress);
  if (review.plan.simulation !== "passed") throw new Error(form.symbol + ": " + review.plan.blockers.map(b => b.message).join(", "));
  const launch = await creator.backend.executeLaunch(review.plan, progress);
  await verifyOriginalLaunch(creator.backend, review.plan, launch);
  if (!launch.createdToken || !launch.createdVault) throw new Error("Missing confirmed launch identity.");

  const { provider, manifest } = trader.backend;
  const usdc = new Contract(manifest.settlementToken, ERC20_ABI, provider);
  const share = new Contract(launch.createdToken, ERC20_ABI, provider);
  const [cash, shares] = await Promise.all([
    balanceAt(usdc, trader.account, launch.blockNumber), balanceAt(share, trader.account, launch.blockNumber),
  ]);
  const fill = await runQuickBuy(trader.backend, {
    account: trader.account, token: launch.createdToken, amountIn: buyUsdcRaw, slippageBps: 100,
  }, progress);
  const [cashAfter, sharesAfter, block] = await Promise.all([
    balanceAt(usdc, trader.account, fill.blockNumber), balanceAt(share, trader.account, fill.blockNumber), provider.getBlock(fill.blockNumber),
  ]);
  if (!block?.hash || cash - cashAfter !== buyUsdcRaw || sharesAfter - shares !== fill.received)
    throw new Error("Trader balance deltas disagree with the confirmed Quick Buy.");
  return { symbol: form.symbol, token: launch.createdToken, vault: launch.createdVault, launch: launch.hash,
    swap: fill.hash, spend: String(buyUsdcRaw), received: String(fill.received),
    block: block.number, blockHash: block.hash, timestamp: block.timestamp };
}
