import type { BatchEvidence } from "./seed/batches";
import { Contract, Interface, formatUnits, toQuantity, type JsonRpcProvider, type JsonRpcSigner, type TransactionReceipt, type TransactionRequest } from "ethers";
import { readStocks, type Stock } from "./seed/stocks";
import type { Address, BlockRef } from "../../frontend/src/fusion/live/types";
import { z } from "zod";
import { addressSchema, hashSchema, err, ok, type Result } from "@fusion/catalog-contracts";
import { INDEX_ERC20_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi";
import { acceptedInput, IndexClient } from "../../frontend/src/fusion/index/client";
import { IndexReadCache } from "../../frontend/src/fusion/index/readCache";
import type { IndexMarket, IndexRoute, IndexQuote } from "../../frontend/src/fusion/index/types";
import { checkIndexLaunchReceipt } from "../../frontend/src/fusion/live/indexReceipt";
import { receiptError } from "../../frontend/src/fusion/live/receiptFailure";
import { checkStrategyFill } from "../../frontend/src/fusion/live/strategyReceipt";
import { strategyReview, validWeights } from "../../frontend/src/fusion/live/strategyReview";
import { asAddress, sameAddress } from "../../frontend/src/fusion/live/units";

export function seedForkMetadata(blockNumber: number) {
  return z.object({ instanceId: hashSchema, chainId: z.literal(31337),
    forkedNetwork: z.object({ forkBlockNumber: z.literal(blockNumber) }) });
}

export function checkSeedFunds(cap: bigint, balance: bigint, gas: bigint, nonce: number, pending: number):
  Result<void, "INSUFFICIENT_USDC" | "NO_GAS" | "PENDING_NONCE"> {
  if (balance < cap) return err("INSUFFICIENT_USDC");
  if (gas <= 0n) return err("NO_GAS");
  if (nonce !== pending) return err("PENDING_NONCE");
  return ok(undefined);
}

export async function seedWallet(rpc: JsonRpcProvider, usdc: string, account: string, cap: bigint) {
  const token = new Contract(usdc, INDEX_ERC20_ABI, rpc);
  const [balance, gas, nonce, pending] = await Promise.all([
    token.balanceOf(account), rpc.getBalance(account), rpc.getTransactionCount(account),
    rpc.getTransactionCount(account, "pending"),
  ]);
  const ready = checkSeedFunds(cap, balance, gas, nonce, pending);
  console.log("Seed wallet", account, "cap", formatUnits(cap, 6), "USDC, available", formatUnits(balance, 6),
    "gas balance", formatUnits(gas, 18), "ETH", ready.kind === "ok" ? "ready" : ready.error);
  return ready;
}

const vault = new Interface(STRATEGY_VAULT_ABI);
const units = z.union([z.bigint().nonnegative(), z.string().regex(/^\d+$/).transform(BigInt)]);
const evidence = z.object({
  account: addressSchema.transform(asAddress), vault: addressSchema.transform(asAddress),
  data: z.string().regex(/^0x[0-9a-f]+$/i),
  strategy: z.object({
    kind: z.enum(["create", "deposit", "redeem"]), target: addressSchema.transform(asAddress),
    maxUsdc: units, gross: units, shares: units, childTotal: units, feesHash: hashSchema, assetsHash: hashSchema,
    quoteBlock: z.object({ number: z.int(), hash: hashSchema, timestamp: z.int() }),
    settlement: z.object({ version: z.literal(1), hash: hashSchema }),
    weights: z.tuple([z.int(), z.int(), z.int(), z.literal(0), z.literal(0)]),
  }),
});

export function seedEvidence(q: IndexQuote) {
  const strategy = strategyReview(q);
  if (strategy.kind === "error") throw new Error(strategy.error.message);
  return { account: q.binding.account, vault: q.predictedVault ?? q.to, data: q.data, strategy: strategy.value };
}

/** The operator journals the reviewed call before submitting and the hash as
 * soon as Anvil returns it. An interrupted call is checked, never replayed. */
export class SeedClient extends IndexClient {
  protected override get creationPricing() { return "funded" as const; }

  private stocks = new Map<Address, Stock>();

  private readonly marketsAtHead = new IndexReadCache<IndexMarket>(64);
  private readonly stockCosts = new IndexReadCache<bigint>(256);

  protected override async independent<T, U>(items: readonly T[], read: (item: T) => Promise<U>) {
    const results = await Promise.allSettled(items.map(read));
    return results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }

  override async unchanged(block: BlockRef) {
    try {
      await super.unchanged(block);
    } catch (cause) {
      this.marketsAtHead.clear();
      this.stockCosts.clear();
      this.stocks.clear();
      throw cause;
    }
  }

  /** mineBatch mines a trade in the next block at the reviewed timestamp. Aerodrome's fee depends on both, and can
   * differ from the head block's fee after a trade there moved the pool. Anvil accepts the block as an override. */
  protected override async callAt(tx: TransactionRequest, block: BlockRef) {
    return z.string().parse(await this.provider.send("eth_call", [this.provider.getRpcTransaction(tx), toQuantity(block.number), {},
      { number: toQuantity(block.number + 1), time: toQuantity(block.timestamp) }]));
  }

  protected override async feeRoute(address: Address, block: BlockRef) {
    const stock = this.stocks.get(address);
    if (stock) return { kind: "aerodrome" as const, pool: stock.pool };
    return super.feeRoute(address, block);
  }

  override async market(address: Address, account?: Address, supplied?: BlockRef, allowChildren = true) {
    if (!supplied) return super.market(address, account, supplied, allowChildren);
    const key = JSON.stringify([supplied.hash, address, account, allowChildren]);
    return this.marketsAtHead.read(key, () => super.market(address, account, supplied, allowChildren),
      market => market.backingUsdc !== undefined);
  }

  override async cost(address: Address, route: IndexRoute, amount: bigint, block: BlockRef) {
    if (route.kind !== "aerodrome") return super.cost(address, route, amount, block);
    const key = JSON.stringify([block.hash, address, route.pool, String(amount)]);
    return this.stockCosts.read(key, () => super.cost(address, route, amount, block));
  }

  async warmStocks(block: BlockRef, width: number) {
    const stocks = await readStocks(this.provider, this.manifest.contracts.executor, block, width);
    await this.unchanged(block);
    this.stocks = stocks;
  }

  override async token(address: Address, block: BlockRef) {
    return this.stocks.get(address)?.token ?? super.token(address, block);
  }

  override async route(address: Address, block: BlockRef) {
    const stock = this.stocks.get(address);
    if (!stock) return super.route(address, block);
    const route = { kind: "aerodrome" as const, pool: stock.pool };
    const ratio = await this.ratio(address, route, block);
    if (!ratio) throw new Error("No active stock price for " + address);
    return { route, ratio };
  }

  async reviewSeed(q: IndexQuote, signer: JsonRpcSigner) {
    const rpc = this.provider;
    if (signer.provider !== rpc || (await rpc.getNetwork()).chainId !== 31337n)
      throw new Error("Expected the local fork signer.");
    const [nonce, pending] = await Promise.all([signer.getNonce(), signer.getNonce("pending")]);
    if (nonce !== pending) throw new Error("Pending seed transaction requires reconciliation.");
    return acceptedInput(await this.prepareFundedForkCall(q, signer));
  }
}

/** Used both immediately and after a crash. The journal serializes bigint as decimal. */
export async function verifySeedReceipt(client: IndexClient, receipt: TransactionReceipt, saved: unknown, batch?: BatchEvidence) {
  const { provider, manifest } = client;
  const { strategy, account, vault: address, data } = evidence.parse(saved);
  const [tx, quoteBlock, mined] = batch ? [batch.tx, batch.parent, batch.mined] : await Promise.all([
    provider.getTransaction(receipt.hash), provider.getBlock(strategy.quoteBlock.number), provider.getBlock(receipt.blockNumber),
  ]);
  if (manifest.executionVersion !== 6 || manifest.chainId !== 31337 || !validWeights(strategy.weights) ||
      quoteBlock?.hash !== strategy.quoteBlock.hash || quoteBlock.number !== strategy.quoteBlock.number ||
      mined?.hash !== receipt.blockHash || mined.number !== receipt.blockNumber ||
      receipt.blockNumber <= strategy.quoteBlock.number || receipt.status !== 1 ||
      !tx?.to || tx.chainId !== 31337n || tx.value !== 0n || tx.blockHash !== receipt.blockHash ||
      tx.hash !== receipt.hash || tx.data !== data || !sameAddress(tx.from, account) || !sameAddress(tx.to, strategy.target))
    throw new Error("Seed transaction differs from the canonical reviewed call.");
  if (strategy.kind === "create") {
    const launch = await checkIndexLaunchReceipt({ reader: { provider, manifest, seedBatch: batch?.transfers ?? true }, receipt, account, predictedVault: address, supplied: tx, review: strategy });
    if (launch.kind === "error") throw receiptError(launch.error);
  } else {
    if (!sameAddress(address, strategy.target)) throw new Error("Seed vault mismatch.");
    const method = strategy.kind === "deposit" ? "depositQuote" : "redeemQuote";
    const [shares, limit] = vault.decodeFunctionData(method, data);
    const fill = await checkStrategyFill({ context: { manifest, provider, receipt, seedBatch: batch?.transfers ?? true }, address, holder: account, shares, purchase: { kind: strategy.kind, limit }, review: strategy });
    if (fill.kind === "error") throw receiptError(fill.error);
  }
}
