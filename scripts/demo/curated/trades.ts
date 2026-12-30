import type { BatchEvidence } from "../seed/batches";
import assert from "node:assert/strict";
import { Contract, Interface, formatUnits, type TransactionReceipt } from "ethers";
import { z } from "zod";
import { addressSchema } from "@fusion/catalog-contracts";
import { INDEX_ERC20_ABI, FEE_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { type SeedClient, verifySeedReceipt } from "../seed-client";
import { approval, type Call, type Prepared } from "../seed/batches";
import type { IndexQuote } from "../../../frontend/src/fusion/index/types";
import { trackedValue } from "../../../frontend/src/fusion/live/stepFailure";
import { vaultReview } from "../../../frontend/src/fusion/live/vaultReview";
import { demoPortfolio } from "../portfolio";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { launchReview, verifyLaunch } from "../launch-evidence";
import { reviewRead } from "./read";
import { activity } from "./collection";
import { CollectionProvider, reconcile, type Run, type Terms, type Operation } from "./journal";

import type { Naming } from "../batch/naming";

const token = new Interface([...INDEX_ERC20_ABI, "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event Approval(address indexed owner,address indexed spender,uint256 value)"]);
const vault = new Interface(FEE_VAULT_ABI);
const approvalReview = z.object({ spender: addressSchema });
export function evidence(value: unknown) {
  const review: unknown = JSON.parse(JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v));
  return { review, proof: hashValue(review) };
}

function delta(receipt: TransactionReceipt, asset: string, holder: string) {
  let change = 0n;
  for (const log of receipt.logs) {
    if (log.address !== asset || log.topics[0] !== token.getEvent("Transfer")?.topicHash) continue;
    const [from, to, amount] = token.decodeEventLog("Transfer", log.data, log.topics);
    if (to === holder) change += BigInt(amount);
    if (from === holder) change -= BigInt(amount);
  }
  return change;
}

export function checkReceipt(op: Terms, receipt: TransactionReceipt, usdc: string) {
  assert.equal(receipt.status, 1);
  assert.equal(receipt.from, op.account);
  assert.equal(receipt.to, op.to);
  if (op.kind === "approval") {
    const { spender } = approvalReview.parse(op.review);
    const entries = receipt.logs.filter(log => log.address === usdc && log.topics[0] === token.getEvent("Approval")?.topicHash);
    assert.equal(entries.length, 1);
    const args = token.decodeEventLog("Approval", entries[0].data, entries[0].topics);
    assert(args.owner === op.account && args.spender === spender && args.value === BigInt(op.amount));
    return;
  }
  assert(op.kind !== "register");
  const sell = op.kind === "redeem";
  const event = sell ? "Redeemed" : "Deposited";
  const entries = receipt.logs.filter(log => log.address === op.vault && log.topics[0] === vault.getEvent(event)?.topicHash);
  assert.equal(entries.length, 1);
  const args = vault.decodeEventLog(event, entries[0].data, entries[0].topics);
  assert(args.holder === op.account && args.shares === BigInt(op.shares) && args[2] === BigInt(op.amount),
    "Trade differs from the reviewed settlement");
  assert.equal(delta(receipt, usdc, op.account), BigInt(op.amount) * (sell ? 1n : -1n));
  assert.equal(delta(receipt, op.vault, op.account), BigInt(op.shares) * (sell ? -1n : 1n));
}

export interface Runtime {
  rpc: CollectionProvider;
  client: SeedClient;
  run: Run;
  instance: string;
  naming: Naming;
  save: () => void;
}

export async function confirm(ctx: Runtime, key: string, write: boolean, batch?: BatchEvidence) {
  const { rpc, run, client } = ctx;
  const op = run.operations[key];
  const result = await reconcile(rpc, op);
  if (result.kind === "error") throw new Error(key + " needs reconciliation: " + result.error);
  const receipt = result.value;
  checkReceipt(op, receipt, client.manifest.settlementToken);
  if (op.state !== "confirmed") {
    if (!write) throw new Error(key + " has a canonical receipt. Resume with curated-add.");
    if (op.kind !== "approval") {
      const { terms } = z.object({ terms: z.object({ kind: z.literal(op.kind), target: z.literal(op.to) }).passthrough() }).parse(op.review);
      await verifySeedReceipt(client, receipt, { ...op, terms }, batch);
    }
    run.operations[key] = { ...op, state: "confirmed", hash: receipt.hash,
      mined: { number: receipt.blockNumber, hash: receipt.blockHash } };
    ctx.save();
  }
}

function journal(ctx: Runtime, key: string, terms: Terms, start: { number: number; hash: string }) {
  return {
    before(nonce: number) {
      assert(!ctx.run.operations[key], "Operation already claimed");
      const op: Operation = { ...terms, start, nonce, state: "intent" };
      ctx.run.operations[key] = op;
      ctx.save();
      ctx.rpc.arm(op);
    },
    sent(hash: string) {
      const op = ctx.run.operations[key];
      assert(op.state === "intent");
      ctx.run.operations[key] = { ...op, state: "sent", hash };
      ctx.save();
    },
  };
}

// A failed unsigned preview can leave a factory allowance that another
// recipe from the same creator consumes. A new approval needs evidence
// of that specific intervening spend, otherwise require manual recovery.
export function nextApproval(operations: Run["operations"], key: string, account: Address, spender: Address) {
  const prefix = key + "-approve";
  const previous = Object.entries(operations)
    .filter(([id]) => id === prefix || id.startsWith(prefix + "-"))
    .map(([, op]) => op).sort((a, b) => b.nonce - a.nonce)[0];
  if (!previous) return prefix;
  if (previous.state !== "confirmed" || previous.kind !== "approval" || previous.account !== account ||
      previous.vault !== spender) return;
  const spent = Object.values(operations).find(op => op.state === "confirmed" && op.account === account &&
    op.nonce > previous.nonce && op.to === spender && (op.kind === "create" || op.kind === "deposit"));
  if (spent) return prefix + "-" + previous.nonce;
}

export async function prepareApproval(ctx: Runtime, key: string, account: Address, spender: Address, cap: bigint) {
  const { rpc, client, run } = ctx;
  const usdc = client.manifest.settlementToken;
  const payment = new Contract(usdc, INDEX_ERC20_ABI, rpc);
  const [balance, start] = await Promise.all([payment.balanceOf(account), client.block()]);
  assert(balance >= cap, "Insufficient USDC");
  const id = nextApproval(run.operations, key, account, spender);
  assert(id && !run.operations[id], "Previously confirmed allowance is missing");
  const data = token.encodeFunctionData("approve", [spender, cap]);
  const terms: Terms = { kind: "approval", account, to: usdc, data, vault: spender,
    amount: String(cap), shares: "0", beforeUsdc: String(balance), beforeShares: "0", ...evidence({ spender }) };
  const prepared = await approval(rpc, usdc, account, spender, cap, journal(ctx, id, terms, start));
  return { ...prepared, async confirmed(receipt: TransactionReceipt, batch: BatchEvidence) {
    await prepared.confirmed(receipt, batch);
    await confirm(ctx, id, true);
  } };
}

export async function prepareTrade(ctx: Runtime, key: string, q: IndexQuote): Promise<Prepared> {
  const account = q.binding.account, target = q.predictedVault ?? q.to;
  const { client, rpc } = ctx;
  const signer = await rpc.getSigner(account);
  assert(q.kind !== "redeemInKind" && q.fees && q.settlement);
  const usdc = new Contract(client.manifest.settlementToken, INDEX_ERC20_ABI, rpc);
  const shares = new Contract(target, INDEX_ERC20_ABI, rpc);
  const beforeUsdc: bigint = await usdc.balanceOf(account);
  const beforeShares: bigint = q.kind === "create" ? 0n : await shares.balanceOf(account);
  const amount = q.kind === "create" ? q.fees.gross : q.estimatedUsdc;
  const review = { ...await launchReview(client, q), terms: await trackedValue(vaultReview(q)), settlement: q.settlement,
    fingerprint: q.fingerprint };
  const terms: Terms = { kind: q.kind, account, to: q.to, data: q.data, vault: target, amount: String(amount),
    shares: String(q.shares), beforeUsdc: String(beforeUsdc), beforeShares: String(beforeShares), ...evidence(review) };
  const call: Call = await client.reviewSeed(q, signer);
  const sign = q.kind === "redeem" ? -1n : 1n;
  return { call, debit: sign * amount, ...journal(ctx, key, terms, q.binding.block),
    async confirmed(_receipt, batch) {
      await confirm(ctx, key, true, batch);
      assert.equal(await shares.balanceOf(account), beforeShares + sign * q.shares);
    } };
}

function done(op: Operation) {
  assert(op?.state === "confirmed", "Missing canonical operation");
  return op;
}

interface RecipeEvidence {
  id: number; key: string; creator: number; name: string; symbol: string;
  picks: readonly { kind: string }[];
}

export async function processRecipe(ctx: Runtime, row: RecipeEvidence, picks: { address: Address; weight: string }[],
  metadataURI: string, wallets: Address[], write: boolean) {
  const { client, rpc, run } = ctx;
  const creator = wallets[row.creator], factory = client.manifest.contracts.factory;
  const { name, symbol } = row;
  const key = row.key + "-create";
  const creation = done(run.operations[key]);
  assert(creation.kind === "create" && creation.account === creator && creation.to === factory);
  const address = asAddress(creation.vault);
  const contract = new Contract(address, FEE_VAULT_ABI, rpc);
  assert.equal(await contract.creator(), creator);
  assert.equal(await contract.metadataURI(), metadataURI);
  const schedule = activity(row.id);
  const holdings = new Map<string, bigint>();
  const track = (op: Operation) => {
    const before = BigInt(op.beforeShares);
    assert.equal(holdings.get(op.account) ?? before, before, "Unexpected demo wallet transfer");
    holdings.set(op.account, before + BigInt(op.shares) * (op.kind === "redeem" ? -1n : 1n));
  };
  for (const order of schedule.purchases) {
    const id = row.key + "-" + order.key;
    const buyer = wallets[order.buyer];
    const op = done(run.operations[id]);
    track(op);
    assert(op.kind === "deposit" && op.account === buyer && op.vault === address && BigInt(op.amount) <= BigInt(order.budget) * 1_000_000n);
  }
  const buy = done(run.operations[row.key + "-buy"]);
  const slot = demoPortfolio(row.id - 1, 96);
  Object.assign(slot.form, { name, symbol, picks: picks.map(p => ({ asset: p.address, weight: p.weight })) });
  await verifyLaunch(rpc, factory, slot, { complete: true, symbol, vault: address, creation: creation.hash,
    deposit: buy.hash, creatorSpent: creation.amount, traderSpent: buy.amount, traderShares: buy.shares, review: creation.review },
    creator, buy.account);
  for (const [i, pick] of row.picks.entries()) {
    if (pick.kind !== "child") continue;
    const asset = picks[i].address;
    const backing = await contract.collateralBalance(asset);
    const child = new Contract(asset, INDEX_ERC20_ABI, rpc);
    assert(backing > 0n && await child.balanceOf(address) >= backing, "Missing child shares");
  }
  const buyer = asAddress(buy.account);
  const acquired = BigInt(buy.shares);
  if (schedule.exit) {
    for (const [step, quantity] of [["half", acquired / 2n], ["exit", acquired - acquired / 2n]] as const) {
      const id = row.key + "-" + step;
      const sale = done(run.operations[id]);
      track(sale);
      assert(sale.kind === "redeem" && sale.account === buyer && sale.vault === address && BigInt(sale.shares) === quantity);
    }
  } else if (write && !run.exits[row.key]) {
    // Check a full USDC exit without consuming this holder's position.
    const exit = await reviewRead(() => client.prepareRedeem({ account: buyer, address, sharesText: formatUnits(acquired, 18), slippage: "1" }));
    assert(exit.estimatedUsdc > 0n);
    const data = await rpc.call({ to: exit.to, from: buyer, data: exit.data, blockTag: exit.binding.block.number });
    assert.equal(vault.decodeFunctionResult("redeemQuote", data)[0], exit.estimatedUsdc);
    run.exits[row.key] = { block: exit.binding.block, shares: String(acquired), proceeds: String(exit.estimatedUsdc) };
    ctx.save();
  }
  if (!schedule.exit) {
    const preview = run.exits[row.key];
    assert(preview && BigInt(preview.shares) === acquired && BigInt(preview.proceeds) > 0n &&
      (await rpc.getBlock(preview.block.number))?.hash === preview.block.hash, "Missing canonical sale preview");
  }
  for (const [holder, expected] of holdings)
    assert.equal(await contract.balanceOf(holder), expected, "Unexpected buyer shares");
  assert(await contract.balanceOf(creator) >= BigInt(creation.shares));
  return address;
}
