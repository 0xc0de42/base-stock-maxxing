import { checkAppBlock, type AppBlockError } from "./app-block";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Contract, formatUnits, parseUnits, type JsonRpcProvider, type JsonRpcSigner } from "ethers";
import { z } from "zod";
import { addressSchema, hashSchema, ok, type Result } from "@fusion/catalog-contracts";
import { INDEX_ERC20_ABI } from "../../../packages/fusion-read/src/indexAbi";
import { VAULT_FIRST_PURCHASE, VAULT_FEE_DEFAULTS, vaultFeeInput } from "../../../frontend/src/fusion/index/vaultFees";
import { asAddress } from "../../../frontend/src/fusion/live/units";
import { demoPortfolio } from "../portfolio";
import type { Address } from "../../../frontend/src/fusion/live/types";
import { demoImageMetadata, type DemoImage } from "../demo-images";
import { launchReview, verifyLaunch } from "../launch-evidence";
import { SeedClient, seedEvidence, verifySeedReceipt } from "../seed-client";
import { indexedSlot } from "../showcase";
import type { Naming } from "../batch/naming";
import { namedSlot } from "../batch/slots";
import { approval, mineBatch, parallel, waves, type Prepared } from "./batches";

const record = z.looseObject({
  symbol: z.string(), vault: addressSchema.transform(asAddress),
  creation: hashSchema.optional(), creationHash: hashSchema.optional(),
  deposit: hashSchema.optional(), depositHash: hashSchema.optional(),
  depositPending: z.boolean().optional(), complete: z.boolean().optional(),
  block: z.int().optional(), blockHash: hashSchema.optional(),
});
const childProof = z.object({
  account: addressSchema.transform(asAddress), vault: addressSchema.transform(asAddress),
  terms: z.object({ kind: z.literal("create"), target: addressSchema.transform(asAddress) }),
});
type Entry = z.infer<typeof record>;
type Seed = {
  instance: string; client: SeedClient; creator: JsonRpcSigner; trader: JsonRpcSigner; app: JsonRpcProvider;
  count: number; width: number; signal: AbortSignal; images: DemoImage[]; naming: Naming;
  read(name: string): unknown; save(name: string, value: unknown): void;
};

export async function checkSeedImages(images: DemoImage[], origin: URL, count: number, width: number) {
  await parallel(images.slice(0, count), width, async image => {
    const response = await fetch(new URL(image.path, origin), { redirect: "error", signal: AbortSignal.timeout(15000) });
    assert(response.ok && createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex") === image.sha256,
      "Invalid demo artwork " + image.id);
  });
}

export async function seedOriginals(input: Seed): Promise<Result<void, AppBlockError>> {
  const { count, width, client, creator, trader, signal, read, save, app, images } = input;
  const { provider: rpc, manifest } = client;
  const usdc = manifest.settlementToken, factory = manifest.contracts.factory;
  const token = new Contract(usdc, INDEX_ERC20_ABI, rpc);
  const fees = vaultFeeInput(VAULT_FEE_DEFAULTS);
  assert(fees.kind === "ok");
  const feeInput = fees.value;
  const purchase = VAULT_FIRST_PURCHASE;
  const cap = parseUnits(purchase.budgetUsdc, 6);
  const children = new Map<string, Address>();
  const indices = Array.from({ length: count }, (_, i) => i);
  // Showcase parents reference their children by fresh symbol; batch naming changes only the minted identity.
  const named = <T extends { form: { name: string; symbol: string } }>(i: number, planned: T) => {
    const result = namedSlot(input.naming, i, planned);
    assert(result.kind === "ok", "Invalid batch slot " + i);
    return result.value;
  };
  const slot = (i: number) => named(i, indexedSlot(i, count, children));
  const file = (i: number) => named(i, demoPortfolio(i, count)).form.symbol + ".json";
  const records = new Map<number, Entry>();
  function entry(i: number) {
    const row = records.get(i);
    assert(row, "Missing seed record");
    return row;
  }
  async function current() {
    const head = await client.block();
    const checked = await checkAppBlock(app, head, signal);
    return checked.kind === "error" ? checked : ok(head);
  }
  await parallel(indices, width, async i => {
    const existing = read(file(i));
    if (existing === undefined) return;
    const row = record.parse(existing);
    assert.equal(row.symbol + ".json", file(i));
    if (row.complete) {
      assert(row.creation && row.deposit && row.block && row.blockHash &&
        (await rpc.getBlock(row.block))?.hash === row.blockHash, "Completed seed changed");
    } else {
      for (const kind of ["creation", "deposit"] as const) {
        if (row[kind] || (kind === "deposit" && !row.depositPending && !row.depositHash)) continue;
        const hash = row[kind + "Hash"];
        assert(typeof hash === "string", "Unconfirmed " + kind + ". Reconcile " + file(i));
        const receipt = await rpc.getTransactionReceipt(hash);
        assert(receipt?.status === 1, "Pending or failed transaction " + hash);
        await verifySeedReceipt(client, receipt, row[kind + "Evidence"]);
        row[kind] = hash;
        if (kind === "deposit") row.depositBlock = receipt.blockNumber;
        save(file(i), row);
      }
    }
    records.set(i, row);
  });
  if (indices.every(i => records.get(i)?.complete)) return ok(undefined);

  // A resumed parent must depend on the same two reviewed, mined children.
  // A stored creation hash alone is insufficient after restoring a checkpoint.
  if (count >= 3 && !records.get(2)?.creation) {
    for (const i of [0, 1]) {
      const row = records.get(i);
      if (!row) continue;
      if (row.complete) {
        await verifyLaunch(rpc, factory, slot(i), row, creator.address, trader.address);
      } else {
        const receipt = row.creation && await rpc.getTransactionReceipt(row.creation);
        assert(receipt && receipt.hash === row.creation, "Missing confirmed child " + row.symbol);
        const proof = childProof.safeParse(row.creationEvidence);
        assert(proof.success && proof.data.account === creator.address && proof.data.vault === row.vault &&
          proof.data.terms.target === factory, "Invalid child review " + row.symbol);
        await verifySeedReceipt(client, receipt, row.creationEvidence);
      }
    }
  }

  // A single bounded allowance per creator. Each vault has a separate trader allowance.
  const approvals = "seed-approvals.json";
  const claim = z.object({ nonce: z.int(), hash: hashSchema.optional(), cap: z.string().regex(/^\d+$/) });
  const saved = read(approvals);
  const claims = saved === undefined ? {} : z.record(z.string(), claim).parse(saved);
  async function approve(wallet: JsonRpcSigner, spenders: { address: string; amount: bigint }[]) {
    for (const group of waves(spenders, width, item => [item.address])) {
      const needed = new Set<string>();
      await parallel(group, width, async ({ address, amount }) => {
        const last = claims[address];
        if (last) {
          assert(last.hash && (await rpc.getTransactionReceipt(last.hash))?.status === 1, "Reconcile approval for " + address);
        }
        if (await token.allowance(wallet.address, address) !== amount) needed.add(address);
      });
      const jobs = group.filter(item => needed.has(item.address)).map(({ address, amount }) =>
        () => approval(rpc, usdc, wallet.address, address, amount, {
          before(nonce) { claims[address] = { nonce, cap: String(amount) }; save(approvals, claims); },
          sent(hash) { claims[address].hash = hash; save(approvals, claims); },
        }));
      await mineBatch(rpc, usdc, input.instance, jobs, signal);
    }
  }
  const missing = indices.filter(i => !records.has(i));
  const leaves = indices.filter(i => i !== 2);
  const parents = indices.filter(i => i === 2);
  const resources = (i: number) => slot(i).form.picks.map(p => p.asset);
  async function prepare(i: number, create: boolean): Promise<Prepared> {
    const { form, phase, buyUsdcRaw } = slot(i);
    const image = images[i % images.length];
    const wallet = create ? creator : trader;
    const quote = create ? await client.prepareCreate(asAddress(wallet.address), {
      name: form.name, symbol: form.symbol, description: "Local fork demo: " + form.name,
      ...(image && { metadataURI: demoImageMetadata(form.name, form.symbol, image) }),
      ...purchase, fees: feeInput, picks: form.picks.map(p => ({ address: p.asset, weight: p.weight })),
    }) : await client.prepareDeposit(asAddress(wallet.address), entry(i).vault, formatUnits(buyUsdcRaw, 6), purchase.slippagePercent);
    assert(quote.fees && (create ? quote.predictedVault : quote.to === entry(i).vault));
    const [call, review] = await Promise.all([client.reviewSeed(quote, wallet), create ? launchReview(client, quote) : undefined]);
    const debit = create ? quote.fees.gross : quote.estimatedUsdc;
    assert(debit > 0n && debit <= (create ? cap : buyUsdcRaw));
    const evidence = seedEvidence(quote);
    const row = create ? record.parse({ symbol: form.symbol, vault: quote.predictedVault, phase, name: form.name,
      review, ...(image && { image }) }) : entry(i);
    return {
      call, debit,
      before(nonce) {
        if (create) Object.assign(row, { creationNonce: nonce, creationEvidence: evidence, creatorSpent: debit });
        else Object.assign(row, { depositNonce: nonce, depositPending: true, depositEvidence: evidence, traderSpent: debit });
        save(file(i), row);
      },
      sent(hash) {
        if (create) row.creationHash = hash;
        else row.depositHash = hash;
        save(file(i), row);
      },
      async confirmed(receipt, batch) {
        await verifySeedReceipt(client, receipt, evidence, batch);
        if (create) row.creation = receipt.hash;
        else { row.deposit = receipt.hash; row.depositBlock = receipt.blockNumber; }
        save(file(i), row);
        records.set(i, row);
      },
    };
  }
  async function trade(list: number[], create: boolean) {
    const pending = list.filter(i => create ? !records.has(i) : !entry(i).deposit);
    for (const group of waves(pending, width, resources)) {
      const checked = await current();
      if (checked.kind === "error") return checked;
      const head = checked.value;
      await mineBatch(rpc, usdc, input.instance, group.map(i => () => prepare(i, create)), signal);
      console.log(create ? "Created" : "Purchased", group.map(i => entry(i).symbol).join(", "), "after", head.number);
    }
    return ok(undefined);
  }
  await approve(creator, [{ address: factory, amount: cap * BigInt(missing.length) }]);
  const created = await trade(leaves, true);
  if (created.kind === "error") return created;
  for (const i of leaves.slice(0, 2)) {
    const row = entry(i);
    assert(row.creation);
    children.set(demoPortfolio(i, count).form.symbol, row.vault);
  }
  const nested = await trade(parents, true);
  if (nested.kind === "error") return nested;
  await approve(creator, [{ address: factory, amount: 0n }]);
  const buys = indices.filter(i => !entry(i).deposit);
  await approve(trader, buys.map(i => ({ address: entry(i).vault, amount: slot(i).buyUsdcRaw })));
  for (const group of [leaves, parents]) {
    const purchased = await trade(group, false);
    if (purchased.kind === "error") return purchased;
  }

  const final = await current();
  if (final.kind === "error") return final;
  const head = final.value;
  await parallel(indices, width, async i => {
    const row = entry(i);
    if (row.complete) return;
    const market = await client.market(row.vault, asAddress(trader.address), head);
    assert(market.userShares > 0n);
    await Promise.all(market.holdings.map(async h => {
      const asset = new Contract(h.token.address, INDEX_ERC20_ABI, rpc);
      assert(await asset.balanceOf(row.vault, { blockTag: head.number }) >= h.amount, "Missing collateral");
    }));
    Object.assign(row, { complete: true, completedWallTime: Date.now(), traderShares: market.userShares,
      backingUsdc: market.backingUsdc, block: head.number, blockHash: head.hash, timestamp: head.timestamp });
    const persisted: unknown = JSON.parse(JSON.stringify(row, (_, v) => typeof v === "bigint" ? String(v) : v));
    await verifyLaunch(rpc, factory, slot(i), persisted, creator.address, trader.address);
    save(file(i), row);
    console.log("Verified", row.symbol, row.vault);
  });
  await client.unchanged(head);
  return ok(undefined);
}
