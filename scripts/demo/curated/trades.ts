import assert from "node:assert/strict";
import { Contract, Interface, formatUnits, parseUnits, type TransactionReceipt } from "ethers";
import { z } from "zod";
import { addressSchema, hashSchema } from "@fusion/catalog-contracts";
import { INDEX_ERC20_ABI, STRATEGY_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { IndexClient } from "../../../frontend/src/fusion/index/client";
import { VAULT_FIRST_PURCHASE, VAULT_FEE_DEFAULTS, vaultFeeInput } from "../../../frontend/src/fusion/index/vaultFees";
import type { IndexQuote } from "../../../frontend/src/fusion/index/types";
import { checkIndexLaunchReceipt } from "../../../frontend/src/fusion/live/indexReceipt";
import { checkStrategyFill } from "../../../frontend/src/fusion/live/strategyReceipt";
import { strategyReview, validWeights } from "../../../frontend/src/fusion/live/strategyReview";
import { demoPortfolio } from "../../../frontend/src/fusion/live/demoPopulation";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { launchReview, verifyLaunch } from "../launch-evidence";
import { reviewRead } from "./read";
import { activity, identity } from "./collection";
import { CollectionProvider, reconcile, type Run, type Terms, type Operation } from "./journal";
import type { Recipe } from "./recipes";

const token = new Interface([...INDEX_ERC20_ABI, "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event Approval(address indexed owner,address indexed spender,uint256 value)"]);
const vault = new Interface(STRATEGY_VAULT_ABI);
const approval = z.object({ spender: addressSchema });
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
    const { spender } = approval.parse(op.review);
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
  client: IndexClient;
  run: Run;
  instance: string;
  save: () => void;
}

const units = z.string().regex(/^\d+$/).transform(BigInt);
const savedReview = z.object({
  strategy: z.object({
    kind: z.enum(["create", "deposit", "redeem"]), target: addressSchema.transform(asAddress),
    maxUsdc: units, gross: units, shares: units, childTotal: units, feesHash: hashSchema, assetsHash: hashSchema,
    quoteBlock: z.object({ number: z.int(), hash: hashSchema, timestamp: z.int() }),
    settlement: z.object({ version: z.literal(1), hash: hashSchema }),
    weights: z.tuple([z.int(), z.int(), z.int(), z.literal(0), z.literal(0)]),
  }),
});

// A crash after broadcast can interrupt the client's normal receipt checks.
// Re-run them before consuming that intent, including nested vault settlement.
async function recoverStrategy(ctx: Runtime, op: Operation, receipt: TransactionReceipt) {
  const { manifest } = ctx.client;
  assert(manifest.executionVersion === 6);
  const { strategy } = savedReview.parse(op.review);
  assert(validWeights(strategy.weights) && strategy.kind === op.kind && strategy.target === op.to &&
    (await ctx.rpc.getBlock(strategy.quoteBlock.number))?.hash === strategy.quoteBlock.hash);
  const account = asAddress(op.account), address = asAddress(op.vault);
  if (op.kind === "create") {
    await checkIndexLaunchReceipt(ctx.client, receipt, account, address, undefined, strategy);
  } else {
    assert(op.kind === "deposit" || op.kind === "redeem");
    const method = op.kind === "deposit" ? "depositQuote" : "redeemQuote";
    const [shares, limit] = vault.decodeFunctionData(method, op.data);
    await checkStrategyFill({ manifest, provider: ctx.rpc, receipt }, address, account, shares,
      { kind: op.kind, limit }, strategy);
  }
}

export async function confirm(ctx: Runtime, key: string, write: boolean, clientVerified = false) {
  const { rpc, run, client } = ctx;
  const op = run.operations[key];
  const result = await reconcile(rpc, op);
  if (result.kind === "error") throw new Error(key + " needs reconciliation: " + result.error);
  const receipt = result.value;
  checkReceipt(op, receipt, client.manifest.settlementToken);
  if (op.state !== "confirmed") {
    if (!write) throw new Error(key + " has a canonical receipt. Resume with curated-add.");
    if (!clientVerified && op.kind !== "approval") await recoverStrategy(ctx, op, receipt);
    run.operations[key] = { ...op, state: "confirmed", hash: receipt.hash,
      mined: { number: receipt.blockNumber, hash: receipt.blockHash } };
    ctx.save();
  }
}

async function submit(ctx: Runtime, key: string, terms: Terms, action: () => Promise<unknown>) {
  const { rpc, run } = ctx;
  assert(!run.operations[key], "Operation already claimed");
  await rpc.authorize(terms, ctx.instance, entry => {
    run.operations[key] = entry;
    ctx.save();
  }, action);
  await confirm(ctx, key, true, true);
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

async function fund(ctx: Runtime, key: string, account: Address, spender: Address, cap: bigint) {
  const { rpc, client, run } = ctx;
  const usdc = client.manifest.settlementToken;
  const payment = new Contract(usdc, INDEX_ERC20_ABI, await rpc.getSigner(account));
  const balance: bigint = await payment.balanceOf(account);
  assert(balance >= cap, "Insufficient USDC");
  const allowance: bigint = await payment.allowance(account, spender);
  if (allowance >= cap) return;
  const id = nextApproval(run.operations, key, account, spender);
  assert(id && !run.operations[id], "Previously confirmed allowance is missing");
  assert.equal(await payment.approve.staticCall(spender, cap), true);
  const data = token.encodeFunctionData("approve", [spender, cap]);
  await submit(ctx, id, { kind: "approval", account, to: usdc, data, vault: spender,
    amount: String(cap), shares: "0", beforeUsdc: String(balance), beforeShares: "0", ...evidence({ spender }) },
    async () => (await payment.approve(spender, cap)).wait(1, 60_000));
  assert.equal(await payment.allowance(account, spender), cap);
}

async function trade(ctx: Runtime, key: string, q: IndexQuote) {
  const account = q.binding.account, target = q.predictedVault ?? q.to;
  const { client, rpc } = ctx;
  const signer = await rpc.getSigner(account);
  assert(q.kind !== "redeemInKind" && q.fees && q.settlement);
  const usdc = new Contract(client.manifest.settlementToken, INDEX_ERC20_ABI, rpc);
  const shares = new Contract(target, INDEX_ERC20_ABI, rpc);
  const beforeUsdc: bigint = await usdc.balanceOf(account);
  const beforeShares: bigint = q.kind === "create" ? 0n : await shares.balanceOf(account);
  const amount = q.kind === "create" ? q.fees.gross : q.estimatedUsdc;
  const review = { ...await launchReview(client, q), strategy: strategyReview(q), settlement: q.settlement, fingerprint: q.fingerprint };
  const terms: Terms = { kind: q.kind, account, to: q.to, data: q.data, vault: target, amount: String(amount),
    shares: String(q.shares), beforeUsdc: String(beforeUsdc), beforeShares: String(beforeShares), ...evidence(review) };
  await submit(ctx, key, terms, () => client.execute(q, signer));
  const sign = q.kind === "redeem" ? -1n : 1n;
  assert.equal(await shares.balanceOf(account), beforeShares + sign * q.shares);
  assert.equal(await usdc.balanceOf(account), beforeUsdc - sign * amount);
}

function done(op: Operation) {
  assert(op?.state === "confirmed", "Missing canonical operation");
  return op;
}

export async function processRecipe(ctx: Runtime, row: Recipe, picks: { address: Address; weight: string }[],
  metadataURI: string, wallets: Address[], write: boolean) {
  const { client, rpc, run } = ctx;
  const creator = wallets[row.creator], factory = client.manifest.contracts.factory;
  const fees = vaultFeeInput(VAULT_FEE_DEFAULTS, 6);
  assert(fees.kind === "ok");
  const { name, symbol, description } = identity(row);
  const key = row.key + "-create";
  if (write && !run.operations[key]) {
    await fund(ctx, key, creator, factory, parseUnits(VAULT_FIRST_PURCHASE.budgetUsdc, 6));
    const quote = await reviewRead(() => client.prepareCreate(creator, { name, symbol, description, metadataURI, picks,
      fees: fees.value, ...VAULT_FIRST_PURCHASE, draftId: hashValue([run.identity, row.id]) }));
    await trade(ctx, key, quote);
  }
  const creation = done(run.operations[key]);
  assert(creation.kind === "create" && creation.account === creator && creation.to === factory);
  const address = asAddress(creation.vault);
  const contract = new Contract(address, STRATEGY_VAULT_ABI, rpc);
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
    if (write && !run.operations[id]) {
      await fund(ctx, id, buyer, address, parseUnits(String(order.budget), 6));
      await trade(ctx, id, await reviewRead(() => client.prepareDeposit(buyer, address, String(order.budget), "1")));
    }
    const op = done(run.operations[id]);
    track(op);
    assert(op.kind === "deposit" && op.account === buyer && op.vault === address && BigInt(op.amount) <= BigInt(order.budget) * 1_000_000n);
  }
  const buy = done(run.operations[row.key + "-buy"]);
  const slot = demoPortfolio(row.id - 1, 96, "");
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
      if (write && !run.operations[id]) {
        assert.equal(await contract.balanceOf(buyer), holdings.get(buyer), "Unexpected buyer shares");
        const quote = await reviewRead(() => client.prepareRedeem(buyer, address, formatUnits(quantity, 18), "1"));
        await trade(ctx, id, quote);
      }
      const sale = done(run.operations[id]);
      track(sale);
      assert(sale.kind === "redeem" && sale.account === buyer && sale.vault === address && BigInt(sale.shares) === quantity);
    }
  } else if (write && !run.exits[row.key]) {
    // Check a full USDC exit without consuming this holder's position.
    const exit = await reviewRead(() => client.prepareRedeem(buyer, address, formatUnits(acquired, 18), "1"));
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
