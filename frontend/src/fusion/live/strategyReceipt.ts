import { err, ok } from "@fusion/catalog-contracts";
import {
  Contract,
  Interface,
  ZeroAddress,
  type AbstractProvider,
  type Log,
  type Result as EventArgs,
  type TransactionReceipt,
} from "ethers";
import { ANVIL_CHAIN_ID } from "../../config/constants";
import { ALLOCATOR_ABI, INDEX_ERC20_ABI, INDEX_FACTORY_ABI, STRATEGY_VAULT_ABI } from "../index/abi";
import { strategyFeeQuote, vaultFeeQuote } from "../index/feePolicy";
import type { IndexDeployment, IndexFeeQuote } from "../index/types";
import type { Checked } from "./receiptFailure";
import { childCommitment, readStrategyAllocator, type StrategyAllocator, type StrategyReview } from "./strategyReview";
import type { Address } from "./types";
import { asAddress, hashValue, sameAddress } from "./units";

const vaultAbi = new Interface(STRATEGY_VAULT_ABI);
const allocatorAbi = new Interface(ALLOCATOR_ABI);
const transfers = new Interface(["event Transfer(address indexed from,address indexed to,uint256 amount)"]);
const escrowAbi = [
  "function vault() view returns(address)",
  "function settlement() view returns(address)",
  "function protocolRecipient() view returns(address)",
  "function creatorRecipient() view returns(address)",
  "function owed(address,address) view returns(uint256)",
  "function totalOwed() view returns(uint256)",
];

export type SeedBatch = true | ((token: string, topic: string) => Promise<Log[]>);

interface Context {
  provider: AbstractProvider;
  manifest: Exclude<IndexDeployment, { executionVersion: 2 }>;
  receipt: TransactionReceipt;
  seedBatch?: SeedBatch;
}
/** A version 6 launch also signs the weights of its allocator. */
type Purchase =
  { kind: "create"; weights?: readonly bigint[]; limit: bigint } | { kind: "deposit" | "redeem"; limit: bigint };

function event(receipt: TransactionReceipt, emitter: Address, abi: Interface, name: string): Checked<EventArgs> {
  const topic = abi.getEvent(name)?.topicHash;
  const logs = receipt.logs.filter((log) => sameAddress(log.address, emitter) && log.topics[0] === topic);
  if (logs.length !== 1)
    return err({ code: "EVENT_MISSING", message: "Expected a unique strategy " + name + " event." });
  return ok(abi.decodeEventLog(name, logs[0].data, logs[0].topics));
}

function transferred(receipt: TransactionReceipt, token: Address, from: string, to: string): bigint {
  const topic = transfers.getEvent("Transfer")?.topicHash;
  let total = 0n;
  for (const log of receipt.logs) {
    if (!sameAddress(log.address, token) || log.topics[0] !== topic) continue;
    const args = transfers.decodeEventLog("Transfer", log.data, log.topics);
    if (sameAddress(args.from, from) && sameAddress(args.to, to)) total += args.amount;
  }
  return total;
}

/** The isolated fork mines each wallet call separately. Concurrent changes to the same
 * balances make attribution ambiguous, so fail closed until the receipt can be verified. */
async function delta(
  block: number,
  read: (at: { blockTag: number }) => Promise<bigint>,
  created = false,
): Promise<bigint> {
  const [before, after] = await Promise.all([created ? 0n : read({ blockTag: block - 1 }), read({ blockTag: block })]);
  return after - before;
}

// The seed runner can include multiple disjoint vaults for one holder in a
// block. Reconcile the entire holder balance and isolate this receipt by hash.
async function holderChangeAtBlock(context: Context, holder: Address, usdc: Contract): Promise<Checked<bigint>> {
  const { receipt, provider, manifest } = context;
  const block = receipt.blockNumber;
  const change = await delta(block, (tag) => usdc.balanceOf(holder, tag));
  if (!context.seedBatch || manifest.chainId !== ANVIL_CHAIN_ID) return ok(change);
  const topic = transfers.getEvent("Transfer")?.topicHash;
  // defect: the interface at the top of this file declares the Transfer event
  if (!topic) throw new Error("Missing settlement transfer ABI.");
  const logs =
    context.seedBatch === true
      ? await provider.getLogs({ address: manifest.settlementToken, blockHash: receipt.blockHash, topics: [topic] })
      : await context.seedBatch(manifest.settlementToken, topic);
  let total = 0n,
    own = 0n;
  for (const log of logs) {
    if (log.blockHash !== receipt.blockHash || log.removed)
      return err({ code: "BLOCK_CHANGED", message: "Unstable seed block." });
    const args = transfers.decodeEventLog("Transfer", log.data, log.topics);
    const value =
      (sameAddress(args.to, holder) ? BigInt(args.amount) : 0n) -
      (sameAddress(args.from, holder) ? BigInt(args.amount) : 0n);
    total += value;
    if (log.transactionHash === receipt.hash) own += value;
  }
  if (total !== change) return err({ code: "DELIVERY_MISMATCH", message: "Unexplained seed wallet balance change." });
  return ok(own);
}

async function checkEscrow({
  context: { manifest, provider, receipt },
  address,
  vault,
  fee,
  created,
}: {
  context: Context;
  address: Address;
  vault: Contract;
  fee: IndexFeeQuote;
  created: boolean;
}): Promise<Checked<void>> {
  const block = receipt.blockNumber,
    at = { blockTag: block },
    token = manifest.settlementToken;
  const target = asAddress(await vault.feeEscrow(at));
  const escrow = new Contract(target, escrowAbi, provider),
    usdc = new Contract(token, INDEX_ERC20_ABI, provider);
  const [owner, settlement, protocol, creator, recipient, issuer, balance, total] = await Promise.all([
    escrow.vault(at),
    escrow.settlement(at),
    escrow.protocolRecipient(at),
    escrow.creatorRecipient(at),
    vault.protocolRecipient(at),
    vault.creator(at),
    delta(block, (tag) => usdc.balanceOf(target, tag)),
    delta(block, (tag) => escrow.totalOwed(tag), created),
  ]);
  const payable = fee.creator + fee.protocol;
  if (
    !sameAddress(owner, address) ||
    !sameAddress(settlement, token) ||
    !sameAddress(protocol, recipient) ||
    (created && !sameAddress(creator, issuer)) ||
    total !== payable ||
    balance !== payable ||
    transferred(receipt, token, address, target) !== payable
  )
    return err({ code: "DELIVERY_MISMATCH", message: "Strategy escrow funding mismatch." });
  // The creator and protocol can share a recipient, including after a recipient update.
  const claims = new Map<string, bigint>([[protocol, fee.protocol]]);
  claims.set(creator, (claims.get(creator) ?? 0n) + fee.creator);
  for (const [payee, amount] of claims) {
    if ((await delta(block, (tag) => escrow.owed(payee, token, tag), created)) !== amount)
      return err({ code: "DELIVERY_MISMATCH", message: "Strategy fee claim mismatch." });
  }
  return ok(undefined);
}

async function checkCredits({
  context: { manifest, provider, receipt },
  address,
  binding,
  fee,
  purchase,
}: {
  context: Context;
  address: Address;
  binding: StrategyAllocator;
  fee: IndexFeeQuote;
  purchase: Purchase;
}): Promise<Checked<void>> {
  const { allocator, target, weights } = binding,
    block = receipt.blockNumber,
    at = { blockTag: block };
  const token = manifest.settlementToken,
    usdc = new Contract(token, INDEX_ERC20_ABI, provider);
  if (purchase.kind === "create") {
    const configuration = event(receipt, target, allocatorAbi, "Configured");
    if (configuration.kind === "error") return configuration;
    const configured = configuration.value;
    const avantis = await allocator.avantis(at);
    if (
      !sameAddress(configured.vault, address) ||
      !sameAddress(configured.settlement, token) ||
      configured.routeConfigHash !== binding.routeConfigHash ||
      !sameAddress(configured.avantis, avantis) ||
      !sameAddress(configured.reserved, ZeroAddress) ||
      (avantis !== ZeroAddress) !== weights[2] > 0 ||
      weights[3] + weights[4] !== 0 ||
      weights.some((weight, i) => BigInt(weight) !== purchase.weights?.[i] || BigInt(weight) !== configured.weights[i])
    )
      return err({
        code: "ALLOCATOR_MISMATCH",
        message: "Strategy allocator does not match the signed weights or destinations.",
      });
  }
  if (!fee.strategy) return err({ code: "DELIVERY_MISMATCH", message: "Missing strategy credits." });
  const amounts = [fee.strategy.avantis, 0n, 0n];
  const total = amounts.reduce((sum, amount) => sum + amount, 0n);
  const [balance, idle] = await Promise.all([
    delta(block, (tag) => usdc.balanceOf(target, tag)),
    Promise.all(amounts.map((_, i) => delta(block, (tag) => allocator.idle(i, tag), purchase.kind === "create"))),
  ]);
  if (
    balance !== total ||
    transferred(receipt, token, address, target) !== total ||
    idle.some((value, i) => value !== amounts[i])
  )
    return err({ code: "DELIVERY_MISMATCH", message: "Strategy allocator credit mismatch." });
  return ok(undefined);
}

function checkFeeEvents({
  receipt,
  address,
  holder,
  deposit,
  fee,
}: {
  receipt: TransactionReceipt;
  address: Address;
  holder: Address;
  deposit: boolean;
  fee: IndexFeeQuote;
}): Checked<void> {
  const charge = event(receipt, address, vaultAbi, "FeeCharged");
  if (charge.kind === "error") return charge;
  const charged = charge.value;
  const mismatch: Checked<never> = err({ code: "DELIVERY_MISMATCH", message: "Strategy fee allocation mismatch." });
  if (
    !sameAddress(charged.holder, holder) ||
    charged.isDeposit !== deposit ||
    charged.gross !== fee.gross ||
    charged.totalFee !== fee.total ||
    charged.protocolFee !== fee.protocol ||
    charged.creatorFee !== fee.creator ||
    charged.accumulationFee !== fee.accumulation
  )
    return mismatch;
  if (!fee.strategy) return ok(undefined);
  const allocation = event(receipt, address, vaultAbi, "FeeAllocated");
  if (allocation.kind === "error") return allocation;
  const allocated = allocation.value;
  if (
    !sameAddress(allocated.holder, holder) ||
    allocated.isDeposit !== deposit ||
    allocated.gross !== fee.gross ||
    allocated.totalFee !== fee.total ||
    allocated.protocol !== fee.protocol ||
    allocated.creatorFee !== fee.creator ||
    allocated.basket !== fee.accumulation ||
    allocated.avantis !== fee.strategy.avantis ||
    allocated.reserved1 !== 0n ||
    allocated.reserved2 !== 0n
  )
    return mismatch;
  return ok(undefined);
}

interface Backing {
  childTotal: bigint;
  settlementDelta: bigint;
  children: string[];
  vaults: Address[];
}

async function checkAssets({
  context,
  address,
  vault,
  purchase,
  assets,
  amounts,
  nested,
}: {
  context: Context;
  address: Address;
  vault: Contract;
  purchase: Purchase;
  assets: Address[];
  amounts: bigint[];
  nested: boolean;
}): Promise<Checked<Backing>> {
  const { manifest, provider, receipt } = context;
  const block = receipt.blockNumber,
    at = { blockTag: block },
    token = manifest.settlementToken;
  const registry = new Contract(manifest.contracts.factory, INDEX_FACTORY_ABI, provider);
  const deposit = purchase.kind !== "redeem";
  let childTotal = 0n,
    settlementDelta = 0n;
  const children: string[] = [],
    vaults: Address[] = [address];
  for (const [i, asset] of assets.entries()) {
    const change = deposit ? amounts[i] : -amounts[i];
    const collateral = await delta(block, (tag) => vault.collateralBalance(asset, tag), purchase.kind === "create");
    if (collateral !== change || (deposit && change === 0n))
      return err({ code: "DELIVERY_MISMATCH", message: "Strategy collateral mismatch." });
    if (sameAddress(asset, token)) {
      settlementDelta += change;
      continue;
    }
    const underlying = new Contract(asset, INDEX_ERC20_ABI, provider);
    const [balance, child] = await Promise.all([
      delta(block, (tag) => underlying.balanceOf(address, tag)),
      registry.isVault(asset, at),
    ]);
    if (balance !== change) return err({ code: "DELIVERY_MISMATCH", message: "Strategy underlying balance mismatch." });
    if (!child) continue;
    if (change === 0n) {
      if (
        receipt.logs.some(
          (log) => sameAddress(log.address, asset) && log.topics[0] === vaultAbi.getEvent("FeeCharged")?.topicHash,
        )
      )
        return err({ code: "DELIVERY_MISMATCH", message: "Skipped child charged a fee." });
      continue;
    }
    if (nested) return err({ code: "REGISTRATION_MISMATCH", message: "Unexpected nested strategy depth." });
    vaults.push(asset);
    const limit = deposit ? transferred(receipt, token, address, asset) : 1n;
    const fill = await checkStrategyFill({
      context,
      address: asset,
      holder: address,
      shares: amounts[i],
      purchase: { kind: deposit ? "deposit" : "redeem", limit },
      review: undefined,
      nested: true,
    });
    if (fill.kind === "error") return fill;
    childTotal += fill.value.total;
    children.push(fill.value.commitment);
  }
  return ok({ childTotal, settlementDelta, children, vaults });
}

/** Verify the parent and each direct leaf independently. A child emits the same fee and share events.
 *
 * The user signs the basket quantities or shares and a USDC limit, but pools can reprice between the
 * quote and the block. A trade may therefore settle anywhere inside the limit: a purchase costs at most
 * that much and a sale pays at least that much. Its fees, and a launch's shares, must follow from the
 * actual price. Seed batches hold the quoted time, so they still have to match the quote exactly. */
export async function checkStrategyFill({
  context,
  address,
  holder,
  shares,
  purchase,
  review,
  nested = false,
}: {
  context: Context;
  address: Address;
  holder: Address;
  shares: bigint;
  purchase: Purchase;
  review?: StrategyReview;
  nested?: boolean;
}): Promise<Checked<{ total: bigint; commitment: string }>> {
  const { manifest, provider, receipt } = context;
  const block = receipt.blockNumber,
    at = { blockTag: block },
    token = manifest.settlementToken;
  const created = purchase.kind === "create",
    deposit = purchase.kind !== "redeem";
  const delivery = event(receipt, address, vaultAbi, deposit ? "Deposited" : "Redeemed");
  if (delivery.kind === "error") return delivery;
  const fill = delivery.value;
  const vault = new Contract(address, STRATEGY_VAULT_ABI, provider);
  const registry = new Contract(manifest.contracts.factory, INDEX_FACTORY_ABI, provider);
  const usdc = new Contract(token, INDEX_ERC20_ABI, provider);
  const [registered, owner, factory, executor, settlement, funded, closed, supply, assets, config, allocator] =
    await Promise.all([
      registry.isVault(address, at),
      registry.vaultOf(address, at),
      vault.factory(at),
      vault.executor(at),
      vault.settlementToken(at),
      vault.funded(at),
      vault.closed(at),
      vault.totalSupply(at),
      vault.constituents(at),
      vault.fees(at),
      manifest.executionVersion === 6
        ? readStrategyAllocator({ provider, manifest, address, vault, blockNumber: block })
        : ok(undefined),
    ]);
  if (allocator.kind === "error") return allocator;
  const binding = allocator.value;
  if (
    !registered ||
    !sameAddress(owner, address) ||
    !sameAddress(factory, manifest.contracts.factory) ||
    !sameAddress(executor, manifest.contracts.executor) ||
    !sameAddress(settlement, token) ||
    !funded ||
    closed !== (supply === 0n) ||
    (deposit && closed) ||
    (binding && config.accumulationBps !== BigInt(binding.weights[0])) ||
    !sameAddress(fill.holder, holder) ||
    shares <= 0n ||
    shares !== fill.shares ||
    !assets.length ||
    assets.length > 10 ||
    assets.length !== fill.amounts.length
  )
    return err({ code: "REGISTRATION_MISMATCH", message: "Strategy vault registration or delivery mismatch." });
  const charge = event(receipt, address, vaultAbi, "FeeCharged");
  if (charge.kind === "error") return charge;
  const gross: bigint = charge.value.gross;
  const rate: bigint = deposit ? config.depositRate : config.withdrawalRate;
  // The last exit leaves no basket to add to, so its part goes to the creator.
  const fee = binding
    ? strategyFeeQuote(gross, rate, binding.weights, closed)
    : vaultFeeQuote(gross, rate, closed ? 0n : config.accumulationBps);
  const fees = checkFeeEvents({ receipt, address, holder, deposit, fee });
  if (fees.kind === "error") return fees;
  const net = gross - fee.total;
  const repriced = !context.seedBatch && !!review && gross !== review.gross;
  if (
    net <= 0n ||
    purchase.limit <= 0n ||
    (created &&
      (purchase.limit !== 5_000_000n ||
        (!repriced && gross * 10_100n > purchase.limit * 10_000n) ||
        shares !== net * 10n ** 12n)) ||
    (deposit
      ? fill.spentQuote !== gross || gross > purchase.limit
      : fill.receivedQuote !== net || net < purchase.limit) ||
    transferred(receipt, token, holder, address) !== (deposit ? purchase.limit : 0n) ||
    transferred(receipt, token, address, holder) !== (deposit ? purchase.limit - gross : net) ||
    transferred(receipt, address, deposit ? ZeroAddress : holder, deposit ? holder : ZeroAddress) !== shares
  )
    return err({ code: "DELIVERY_MISMATCH", message: "Strategy spend, refund or share delivery mismatch." });
  const tokens: Address[] = Array.from(assets, asAddress);
  if (
    review &&
    ((!repriced && (review.shares !== shares || review.gross !== gross || review.feesHash !== hashValue(fee))) ||
      review.assetsHash !== hashValue([tokens.map((asset) => asset.toLowerCase()), fill.amounts]) ||
      hashValue(binding?.weights ?? null) !== hashValue(review.weights ?? null))
  )
    return err({ code: "REVIEW_MISMATCH", message: "The strategy receipt differs from the reviewed quote." });
  const shareChange = deposit ? shares : -shares;
  const [supplyChange, holderChange, cash, principalCash, funding, basket, escrow, credits] = await Promise.all([
    delta(block, (tag) => vault.totalSupply(tag), created),
    delta(block, (tag) => vault.balanceOf(holder, tag), created),
    delta(block, (tag) => vault.cashBalance(tag), created),
    created ? 0n : vault.previewCash(shares, deposit, { blockTag: block - 1 }),
    delta(block, (tag) => usdc.balanceOf(address, tag)),
    checkAssets({ context, address, vault, purchase, assets: tokens, amounts: Array.from(fill.amounts), nested }),
    checkEscrow({ context, address, vault, fee, created }),
    binding ? checkCredits({ context, address, binding, fee, purchase }) : ok(undefined),
  ]);
  if (basket.kind === "error") return basket;
  if (escrow.kind === "error") return escrow;
  if (credits.kind === "error") return credits;
  const backing = basket.value;
  const unmatched: Checked<never> = err({
    code: "DELIVERY_MISMATCH",
    message: "Strategy shares, basket cash or nested fees do not match the receipt.",
  });
  if (
    supplyChange !== shareChange ||
    holderChange !== shareChange ||
    funding !== backing.settlementDelta + cash ||
    cash !== fee.accumulation + (deposit ? principalCash : -principalCash) ||
    (review && !repriced && backing.childTotal !== review.childTotal)
  )
    return unmatched;
  if (!nested) {
    const paid = await holderChangeAtBlock(context, holder, usdc);
    if (paid.kind === "error") return paid;
    if (paid.value !== (deposit ? -gross : net)) return unmatched;
  }
  if (review?.settlement) {
    // Block deltas cannot isolate concurrent trades, even if their changes happen to cancel.
    const logs = await provider.getLogs({ address: backing.vaults, fromBlock: block, toBlock: block });
    if (!logs.length || logs.some((log) => log.transactionHash !== receipt.hash || log.blockHash !== receipt.blockHash))
      return err({
        code: "INCOMPLETE_RECEIPT",
        message: "Unable to isolate this vault transaction in its block. Reconciliation required.",
      });
  }
  // Child fees follow the child's cost, which checkAssets has verified against the child's own receipt.
  if (review?.settlement && !repriced && review.settlement.hash !== hashValue([principalCash, backing.children]))
    return err({
      code: "REVIEW_MISMATCH",
      message: "Individual child vault terms or retained cash differ from the reviewed quote.",
    });
  return ok({
    total: fee.total,
    commitment: childCommitment({
      vault: address,
      shares,
      cash: principalCash,
      fees: fee,
      assets: tokens,
      amounts: Array.from(fill.amounts),
    }),
  });
}
