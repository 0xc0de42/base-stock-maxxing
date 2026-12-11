import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { none, ok, err, assetRowSchema } from "@fusion/catalog-contracts";
import { decodeCandidate, type ProviderRead } from "../../../backend/src/catalog/providers.ts";
import { createAssetCollection } from "../../../backend/src/assets/collection.ts";
import { normalizeCatalog, decimal, mergeAssets } from "../../../backend/src/assets/normalize.ts";
import { projectFusion, sumBacking } from "../../../backend/src/assets/fusion.ts";
import { decodeDepositDeployment } from "../../../backend/src/assets/deployment.ts";
const address = "0x1111111111111111111111111111111111111111";
const block = { number: 25, hash: `0x${"ab".repeat(32)}`, timestamp: 100 };
const scope = { chainId: 8453 as const, deploymentId: "fixture" };
const execution = { kind: "source-chain" as const };
const fusion = (values: Array<bigint | undefined>, supply = 10n ** 18n) => projectFusion({ address, name: "Basket", symbol: "B", creator: address, supply, backing: sumBacking(values), block, fetchedAtMs: 100_000, execution, deploymentId: scope.deploymentId });
function bankr(price: number | null, volume = 0) {
  const parsed = decodeCandidate("bankr", { tokenAddress: address, chain: "base", provider: "bankr_v4", poolId: block.hash, name: "Token", symbol: "T", market: { priceUsd: price, marketCapUsd: price === null ? null : 100, volume24hUsd: volume } }, 100_000);
  assert.equal(parsed.kind, "ok"); if (parsed.kind !== "ok") throw new Error("fixture"); return parsed.value;
}
test("Fusion complete backing produces exact USDC NAV and partial backing never produces NAV", () => {
  const complete = fusion([100_000_000n], 2n * 10n ** 18n);
  assert.equal(complete.valuation.primary.status, "available");
  if (complete.valuation.primary.status === "available") assert.equal(complete.valuation.primary.value.amount, "50.0");
  assert.equal(complete.extension.kind, "fusion");
  const partial = fusion([100_000_000n, undefined]);
  assert.deepEqual(partial.valuation.primary, { status: "unavailable", reason: "incomplete-valuation" });
  if (partial.extension.kind === "fusion" && partial.extension.backing.status === "available") assert.equal(partial.extension.backing.value.coverage, "partial");
  assert.equal(assetRowSchema.safeParse(partial).success, true);
});
test("zero backing is observed, zero share supply does not fabricate NAV", () => {
  const zero = fusion([0n]); assert.equal(zero.valuation.primary.status, "available");
  const noShares = fusion([0n], 0n); assert.equal(noShares.valuation.primary.status, "unavailable");
});
test("provider normalization retains zero volume and unpriced launch absence", () => {
  const priced = normalizeCatalog(bankr(1).row, scope.deploymentId, execution);
  assert.equal(priced.volume24h.status, "available");
  if (priced.volume24h.status === "available") assert.equal(priced.volume24h.value.amount, "0");
  const unpriced = normalizeCatalog(bankr(null).row, scope.deploymentId, execution);
  assert.equal(unpriced.valuation.primary.status, "unavailable"); assert.equal(unpriced.volume24h.status, "unavailable");
  assert.equal(decimal(1e-18), "0.000000000000000001"); assert.equal(decimal(1e21), "1000000000000000000000");
});
test("registry identity keeps NAV and USD alternative from duplicate provider", () => {
  const [row] = mergeAssets([normalizeCatalog(bankr(1).row, scope.deploymentId, execution), fusion([10_000_000n])]);
  assert.deepEqual(row.provenance, ["fusion", "bankr"]); assert.equal(row.classification, "fusion-portfolio");
  if (row.valuation.primary.status === "available") assert.equal(row.valuation.primary.value.currency, "USDC");
  assert.equal(row.valuation.alternatives.length, 1);
});
test("collection coalesces views and preserves observations through cache; healthy source survives outage", async () => {
  let calls = 0, time = 100_000;
  const read: ProviderRead = async source => { calls++; return source === "bankr" ? ok({ rows: [bankr(1)], next: none(), fetchedAtMs: 99_000 }) : err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() }); };
  const collection = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [fusion([10n])], execution, enumeration: "complete", fetchedAtMs: 98_000 }) }], read, () => time);
  const [a, b] = await Promise.all([collection(scope), collection(scope)]);
  assert.deepEqual(a, b); assert.equal(calls, 3); assert.equal(a.kind, "ok");
  if (a.kind === "ok") { assert.equal(a.value.rows.length, 1); assert.equal(a.value.sources.find(s => s.source === "clanker")?.status, "unavailable"); }
  time += 100; assert.deepEqual(await collection(scope), a); assert.equal(calls, 3);
  assert.deepEqual(await collection({ ...scope, deploymentId: "unknown" }), err({ code: "UNSUPPORTED_DEPLOYMENT" }));
});
test("invalid deployment manifests are typed failures", () => {
  assert.deepEqual(decodeDepositDeployment({ chainId: 31337 }), err({ code: "DEPLOYMENT_INVALID" }));
});

import { Block, Interface, JsonRpcProvider, Log, Network, type BlockTag, type TransactionRequest } from "ethers";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { createFusionReader } from "../../../backend/src/assets/fusion.ts";
const factoryAddress = "0x2222222222222222222222222222222222222222", executorAddress = "0x3333333333333333333333333333333333333333";
const settlement = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
class RegistryProvider extends JsonRpcProvider {
  pinned: unknown[] = [];
  replaced = false;
  factory = new Interface(INDEX_FACTORY_ABI);
  vault = new Interface(INDEX_VAULT_ABI);
  constructor() { super("http://unused.invalid"); }
  override async getNetwork() { return new Network("fixture", 31337); }
  override async getBlock(tag: BlockTag) {
    return new Block({ number: 25, hash: this.replaced && tag === 25 ? `0x${"cd".repeat(32)}` : block.hash, timestamp: 100, parentHash: block.hash, parentBeaconBlockRoot: null, nonce: "0x0000000000000000", difficulty: 0n, gasLimit: 1n, gasUsed: 0n, stateRoot: block.hash, receiptsRoot: block.hash, miner: address, prevRandao: block.hash, extraData: "0x", baseFeePerGas: 1n, transactions: [] }, this);
  }
  override async getLogs() {
    const event = this.factory.getEvent("PortfolioCreated"); assert.ok(event);
    const encoded = this.factory.encodeEventLog(event, [address, address, address, 10n ** 18n, 10_000_000n]);
    return [new Log({ address: factoryAddress, blockHash: block.hash, blockNumber: 25, data: encoded.data, topics: encoded.topics, transactionHash: block.hash, transactionIndex: 0, index: 0, removed: false }, this)];
  }
  override async call(tx: TransactionRequest) {
    this.pinned.push(tx.blockTag);
    const iface = String(tx.to).toLowerCase() === factoryAddress ? this.factory : this.vault;
    const parsed = iface.parseTransaction({ data: String(tx.data) }); assert.ok(parsed);
    const values: Record<string, unknown> = { issuanceModel: "deposit", executionVersion: 2n, implementation: address, settlementToken: settlement, executor: executorAddress, isVault: true,
      name: "Onchain", symbol: "ON", metadataURI: "data:application/json," + encodeURIComponent(JSON.stringify({ image: "/demo-images/" + "a".repeat(64) + ".png" })), creator: address, totalSupply: 2n * 10n ** 18n, constituents: [settlement], factory: factoryAddress, collateralBalance: 100_000_000n };
    return iface.encodeFunctionResult(parsed.name, [values[parsed.name]]);
  }
}
const manifest = { schemaVersion: 1 as const, issuanceModel: "deposit" as const, executionVersion: 2 as const, chainId: 31337 as const, settlementToken: settlement, deploymentBlock: 25, contracts: { factory: factoryAddress, implementation: address, executor: executorAddress } } as const;
test("registry adapter pins every contract read, isolates fork identity, and rejects replaced block", async () => {
  const provider = new RegistryProvider();
  try {
    const read = createFusionReader(manifest, provider, () => 100_000);
    const result = await read(); assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
      assert.equal(result.value.rows.length, 1);
      assert.equal(result.value.execution.kind, "fork");
      assert.equal(result.value.rows[0].identity.chainId, 8453);
      assert.deepEqual(result.value.rows[0].metadata.image, { kind: "some", value: "/demo-images/" + "a".repeat(64) + ".png" });
      assert.equal(result.value.rows[0].valuation.primary.status, "available");
    }
    assert.ok(provider.pinned.length > 10); assert.ok(provider.pinned.every(tag => tag === 25));
    provider.replaced = true;
    assert.deepEqual(await read(), err({ code: "BLOCK_REPLACED" }));
  } finally { provider.destroy(); }
});

test("collection starts independent sources together and bounds a hung registry while retaining provider rows", async () => {
  const calls: string[] = [];
  const keepAlive = setTimeout(() => undefined, 1000);
  try {
    const collection = createAssetCollection([{ ...scope, execution, fusion: async signal => {
      calls.push("fusion"); assert.ok(signal); return new Promise(() => undefined);
    } }], async source => {
      calls.push(source);
      return ok({ rows: source === "bankr" ? [bankr(1)] : [], next: none(), fetchedAtMs: 100_000 });
    }, () => 100_000, { scanMs: 10, deadlineMs: 30 });
    const started = performance.now();
    const result = await collection(scope);
    assert.ok(performance.now() - started < 500);
    assert.deepEqual(calls.sort(), ["bankr", "clanker", "fusion", "stocks"]);
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
      assert.equal(result.value.rows.length, 1);
      assert.equal(result.value.sources.find(source => source.source === "fusion")?.status, "unavailable");
    }
  } finally { clearTimeout(keepAlive); }
});

test("collection retains completed pages and stops scheduling after its scan budget", async () => {
  let pages = 0;
  const collection = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: 100_000 }) }], async source => {
    if (source !== "bankr") return ok({ rows: [], next: none(), fetchedAtMs: 100_000 });
    pages++;
    await new Promise(resolve => setTimeout(resolve, 20));
    return ok({ rows: [bankr(1)], next: { kind: "some", value: "next" }, fetchedAtMs: 100_000 });
  }, () => 100_000, { scanMs: 5, deadlineMs: 100 });
  const result = await collection(scope);
  assert.equal(pages, 1);
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") {
    assert.equal(result.value.rows.length, 1);
    assert.equal(result.value.sources.find(source => source.source === "bankr")?.enumeration, "partial");
  }
});

test("duplicate metric selection preserves complete coverage over a newer partial observation", () => {
  const complete = normalizeCatalog(bankr(1).row, scope.deploymentId, execution);
  const partial = structuredClone(complete);
  if (complete.volume24h.status !== "available" || partial.volume24h.status !== "available") throw new Error("fixture");
  complete.volume24h.value.interval.coverage = "complete";
  partial.volume24h.value.interval.coverage = "partial";
  partial.volume24h.context.fetchedAtMs += 1000;
  partial.volume24h.value.amount = "123";
  assert.deepEqual(mergeAssets([complete, partial])[0].volume24h, complete.volume24h);
});

test("schema-normalized fork execution survives collection and load equality checks", async () => {
  const execution = { kind: "fork" as const, chainId: 31337, sourceChainId: 8453 as const, instanceId: "fixture-fork", forkBlock: { number: "25", hash: block.hash } };
  const row = assetRowSchema.parse({ ...fusion([10n]), execution });
  assert.notEqual(JSON.stringify(row.execution), JSON.stringify(execution));
  const collection = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [row], execution, enumeration: "complete", fetchedAtMs: 100_000 }) }],
    async () => ok({ rows: [], next: none(), fetchedAtMs: 100_000 }), () => 100_000);
  const result = await collection(scope); assert.equal(result.kind, "ok");
  const { createAssetLoadService } = await import("../../../backend/src/assets/load.ts");
  const loaded = await createAssetLoadService(collection, () => 100_000)({ kind: "initial", query: { view: "discover", scope, filters: { search: "", sources: ["fusion"] }, sort: "name" } });
  assert.equal(loaded.status, 200);
});

test("failed refresh retains stale provider observations and expires the bounded fallback", async () => {
  let time = 100_000, failed = false;
  const collection = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: time }) }], async source => {
    if (failed) return err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() });
    return ok({ rows: source === "bankr" ? [bankr(1)] : [], next: none(), fetchedAtMs: time });
  }, () => time);
  const first = await collection(scope); assert.equal(first.kind, "ok");
  failed = true; time += 16_000;
  const fallback = await collection(scope); assert.equal(fallback.kind, "ok");
  if (first.kind === "ok" && fallback.kind === "ok") {
    const before = first.value.rows[0].valuation.primary, after = fallback.value.rows[0].valuation.primary;
    assert.equal(after.status, "stale");
    if (before.status === "available" && after.status === "stale") {
      assert.deepEqual(after.context, before.context); assert.deepEqual(after.value, before.value);
    }
    assert.equal(fallback.value.sources.find(source => source.source === "bankr")?.status, "stale");
    assert.equal(fallback.value.sources.find(source => source.source === "bankr")?.enumeration, "partial");
  }
  time += 300_000;
  const expired = await collection(scope); assert.equal(expired.kind, "ok");
  if (expired.kind === "ok") assert.equal(expired.value.rows.length, 0);
});

test("cache hits validate canonical Fusion blocks and rebuild without orphaned observations", async () => {
  let reads = 0, checks = 0, replaced = false;
  const collection = createAssetCollection([{ ...scope, execution,
    fusion: async () => { reads++; return replaced ? err({ code: "BLOCK_REPLACED" }) : ok({ rows: [fusion([10n])], execution, enumeration: "complete", fetchedAtMs: 100_000 }); },
    validateFusion: async value => { checks++; assert.equal(value.rows.length, 1); return !replaced; },
  }], async source => ok({ rows: source === "bankr" ? [bankr(2)] : [], next: none(), fetchedAtMs: 100_000 }), () => 100_000);
  assert.equal((await collection(scope)).kind, "ok");
  assert.equal((await collection(scope)).kind, "ok");
  assert.equal(reads, 1); assert.equal(checks, 1);
  replaced = true;
  const rebuilt = await collection(scope); assert.equal(rebuilt.kind, "ok");
  assert.equal(reads, 2); assert.equal(checks, 2);
  if (rebuilt.kind === "ok") {
    assert.equal(rebuilt.value.rows[0].classification, "token");
    assert.deepEqual(rebuilt.value.rows[0].provenance, ["bankr"]);
    assert.equal(rebuilt.value.sources.find(source => source.source === "fusion")?.status, "unavailable");
  }
});

test("Fusion refresh fallback requires canonical validation and keeps original block context", async () => {
  let time = 100_000, failed = false, valid = true;
  const collection = createAssetCollection([{ ...scope, execution,
    fusion: async () => failed ? err({ code: "RPC_UNAVAILABLE" }) : ok({ rows: [fusion([10n])], execution, enumeration: "complete", fetchedAtMs: 100_000 }),
    validateFusion: async () => valid,
  }], async () => ok({ rows: [], next: none(), fetchedAtMs: time }), () => time);
  const original = await collection(scope); assert.equal(original.kind, "ok");
  failed = true; time += 16_000;
  const retained = await collection(scope); assert.equal(retained.kind, "ok");
  if (retained.kind === "ok" && original.kind === "ok") {
    const before = original.value.rows[0].valuation.primary, after = retained.value.rows[0].valuation.primary;
    assert.equal(after.status, "stale");
    if (before.status === "available" && after.status === "stale") assert.deepEqual(after.context, before.context);
    assert.equal(retained.value.sources.find(source => source.source === "fusion")?.status, "stale");
  }
  valid = false;
  const rejected = await collection(scope); assert.equal(rejected.kind, "ok");
  if (rejected.kind === "ok") assert.equal(rejected.value.rows.length, 0);
});

test("collection retains Clanker provider order independently of normalized identity order", async () => {
  const makeCandidate = (token: string) => {
    const deployment = BASE_CLANKER_DEPLOYMENTS[0];
    assert.ok(deployment);
    const decoded = decodeCandidate("clanker", { factory_address: deployment.factory, type: deployment.type, contract_address: token, name: "Ranked", symbol: "R", chain_id: 8453,
      related: { market: { priceUsd: 1 } } }, 100_000);
    if (decoded.kind !== "ok") assert.fail("Invalid Clanker fixture");
    return decoded.value;
  };
  const first = makeCandidate("0x9999999999999999999999999999999999999999");
  const second = makeCandidate(address);
  const read: ProviderRead = async source => ok({ rows: source === "clanker" ? [first, second, first] : [], next: none(), fetchedAtMs: 100_000 });
  const load = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: 100_000 }) }], read, () => 100_000);
  const result = await load(scope);
  if (result.kind !== "ok") assert.fail();
  assert.deepEqual(result.value.clankerRanking, [first.row.identity.address.toLowerCase(), second.row.identity.address.toLowerCase()]);
});
