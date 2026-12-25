import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { none, ok, err, some, assetRowSchema, assetDestinationQuery, decodeAssetLoadHttpResponseV2, type CatalogRow } from "@fusion/catalog-contracts";
import { decodeCandidate, type ProviderRead } from "../../../backend/src/catalog/providers.ts";
import { createCatalogService } from "../../../backend/src/catalog/service.ts";
import { createAssetCollection } from "../../../backend/src/assets/collection.ts";
import { createAssetLoadServiceV2 } from "../../../backend/src/assets/loadV2.ts";
import { normalizeCatalog, decimal, mergeAssets } from "../../../backend/src/assets/normalize.ts";
import { projectFusion, sumBacking } from "../../../backend/src/assets/fusion.ts";
import { decodeDepositDeployment } from "../../../backend/src/assets/deployment.ts";
import { approvedVaultClankerAssets } from "../../../backend/src/assets/approvedVaultAssets.ts";
import { pinnedBlock } from "../../../backend/src/assets/indexedFork.ts";
import { VaultWiringError, verifyVaultWiring } from "../../../packages/fusion-read/src/vaultWiring.ts";
import { basePin } from "../../helpers/backend-settings.mts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { vaultFixture } from "./fixtures/vault.mts";
const address = "0x1111111111111111111111111111111111111111";
const block = { number: 25, hash: `0x${"ab".repeat(32)}`, timestamp: 100 };
const scope = { chainId: 8453 as const, deploymentId: "fixture" };
const execution = { kind: "source-chain" as const };
const fusion = (values: Array<bigint | undefined>, supply = 10n ** 18n) => projectFusion({ address, name: "Basket", symbol: "B", creator: address, supply, backing: sumBacking(values), block, fetchedAtMs: 100_000, execution, deploymentId: scope.deploymentId });
function launchCandidate(price: number | null, volume = 0) {
  const parsed = decodeCandidate("clanker", { contract_address: address, chain_id: 8453, factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4",
    name: "Token", symbol: "T", related: { market: { priceUsd: price, marketCap: price === null ? null : 100, volume24h: price === null ? null : volume } } }, 100_000);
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
  const priced = normalizeCatalog(launchCandidate(1).row, scope.deploymentId, execution);
  assert.equal(priced.volume24h.status, "available");
  if (priced.volume24h.status === "available") assert.equal(priced.volume24h.value.amount, "0");
  const unpriced = normalizeCatalog(launchCandidate(null).row, scope.deploymentId, execution);
  assert.equal(unpriced.valuation.primary.status, "unavailable"); assert.equal(unpriced.volume24h.status, "unavailable");
  assert.equal(decimal(1e-18), "0.000000000000000001"); assert.equal(decimal(1e21), "1000000000000000000000");
});
test("approved Clanker identities remain selectable when the provider fails without creating a market mark or rank", async () => {
  const unpriced = normalizeCatalog(launchCandidate(null).row, scope.deploymentId, execution);
  const approved = assetRowSchema.parse({ ...unpriced, provenance: ["clanker"], metadata: { ...unpriced.metadata, symbol: "APPROVED" } });
  const collection = createAssetCollection([{
    ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: 100_000 }),
    approvedClanker: async requested => !requested || requested === address ? [approved] : [],
  }], async source => err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() }), { logger: silentLogger, now: () => 100_000 });
  for (const requested of [undefined, [address]]) {
    const result = await collection({ scope, sources: ["clanker"], addresses: requested });
    assert.equal(result.kind, "ok");
    assert.deepEqual(result.value.rows.map(row => row.metadata.symbol), ["APPROVED"]);
    assert.equal(result.value.rows[0].valuation.primary.status, "unavailable");
    assert.equal(result.value.sources[0].status, "stale");
    assert.equal(result.value.sources[0].enumeration, "partial");
    assert.deepEqual(result.value.clankerRanking, []);
  }
  const stocks = await collection({ scope, sources: ["stocks"] });
  assert.equal(stocks.kind, "error");
});
function stockRow(fetchedAtMs: number): CatalogRow {
  const identity = { chainId: 8453, address };
  const market = { source: "stocks", fetchedAtMs, measuredAtMs: none(), block: none() } as const;
  const measured = { ...market, block: some({ number: "25", hash: block.hash }), measuredAtMs: some(fetchedAtMs - 1000) };
  const interval = { startMs: fetchedAtMs - 86_400_000, endMs: fetchedAtMs, coverage: "unknown" } as const;
  return {
    identity, execution, symbol: "TESTc", name: "Test", creator: none(), logoUrl: none(), provenance: ["stocks"], launchedAtMs: none(),
    price: { status: "available", context: market, value: { amount: 125, unit: "USD" } },
    volume: { status: "available", context: market, value: { amount: 0, unit: "USD", interval } },
    change: { status: "available", context: market, value: { amount: -0.75, unit: "percentage-points", interval } },
    reportedChanges: [{ status: "available", context: market, value: { amount: -0.75, unit: "percentage-points", coverage: "unknown", windowHours: 24 } }],
    supply: { status: "available", context: measured, value: { raw: "200000000", decimals: 8, currency: identity } },
    supplyValueUsd: { status: "available", context: measured, value: { amount: 250, unit: "USD" } },
  };
}
test("stock market metrics keep the paired market, measured supply, and returns together across merged sources", () => {
  const candidate = stockRow(90_000_000);
  const stock = normalizeCatalog(candidate, scope.deploymentId, execution);
  assert.equal(stock.valuation.primary.status, "available");
  assert.equal(stock.valuation.primary.value.amount, "125");
  assert.equal(stock.valuation.primary.value.valuationMethod, "Aerodrome CL10 · DEX Screener");
  assert.equal(stock.returns["24h"].status, "available");
  assert.equal(stock.returns["24h"].value.amount, "-0.75");
  assert.equal(stock.returns["24h"].value.coverage, "unknown");
  assert.equal(stock.volume24h.status, "available");
  assert.equal(stock.volume24h.value.amount, "0");
  assert.deepEqual(stock.volume24h.value.venues, ["Aerodrome CL10"]);
  assert.equal(stock.supplyValue.status, "available");
  assert.equal(stock.supplyValue.context.derivation.kind, "derived");
  assert.deepEqual(stock.supplyValue.value, { amount: "250", currency: "USD", basis: "total-supply",
    supply: { currency: candidate.identity, decimals: 8, raw: "200000000" }, block: { number: "25", hash: block.hash } });
  const other = normalizeCatalog(launchCandidate(1).row, scope.deploymentId, execution);
  if (other.valuation.primary.status === "available") other.valuation.primary.context.fetchedAtMs = 100_000_000;
  const [merged] = mergeAssets([other, stock]);
  assert.deepEqual(merged, { ...stock, provenance: ["stocks", "clanker"] });
  assert(assetRowSchema.safeParse(merged).success);
  const withoutSupply = normalizeCatalog({ ...candidate, supply: { status: "unavailable", reason: "provider-failed" } }, scope.deploymentId, execution);
  assert.deepEqual(withoutSupply.supplyValue, { status: "unavailable", reason: "incomplete-valuation" });
});
test("a partial stock response keeps fresh fields, ages missing marks and expires old values in load V2", async () => {
  const start = 90_000_000;
  let time = start;
  const read: ProviderRead = async source => {
    const row = stockRow(time);
    if (time > start) row.volume = { status: "unavailable", reason: "provider-failed" };
    return ok({ rows: [{ row, launchedAtMs: none() }], next: none(), fetchedAtMs: time,
      ...(time > start && { warning: { source, code: "SOURCE_RATE_LIMITED" as const, retryAtMs: none<number>() } }) });
  };
  const collection = createAssetCollection([{ ...scope, execution, fusion: async () => err({ code: "RPC_UNAVAILABLE" }) }], read, { logger: silentLogger, now: () => time });
  const service = createAssetLoadServiceV2(collection, { logger: silentLogger, now: () => time });
  const load = async () => {
    const result = decodeAssetLoadHttpResponseV2(await service({ version: 2, kind: "query", query: assetDestinationQuery(scope, "stocks") }));
    assert.equal(result.kind, "ok");
    assert.equal(result.value.status, 200);
    assert.equal(result.value.body.kind, "query");
    const { pages, sources } = result.value.body.snapshot;
    assert.equal(pages[0].rows.length, 1);
    return { row: pages[0].rows[0], health: sources[0] };
  };
  assert.equal((await load()).health.status, "healthy");
  time += 31_000;
  const { row, health } = await load();
  assert.equal(health.status, "stale");
  assert.deepEqual(health.reason, some("rate-limited"));
  assert.equal(row.valuation.primary.status, "available");
  assert.equal(row.valuation.primary.context.fetchedAtMs, time);
  assert.equal(row.volume24h.status, "stale");
  assert.equal(row.volume24h.context.fetchedAtMs, start);
  time += 300_000;
  assert.deepEqual((await load()).row.volume24h, { status: "unavailable", reason: "upstream-failure" });
});
test("registry identity keeps NAV and USD alternative from duplicate provider", () => {
  const [row] = mergeAssets([normalizeCatalog(launchCandidate(1).row, scope.deploymentId, execution), fusion([10_000_000n])]);
  assert.deepEqual(row.provenance, ["fusion", "clanker"]); assert.equal(row.classification, "fusion-portfolio");
  if (row.valuation.primary.status === "available") assert.equal(row.valuation.primary.value.currency, "USDC");
  assert.equal(row.valuation.alternatives.length, 1);
});
test("collection coalesces views and preserves observations through cache; healthy source survives outage", async () => {
  let calls = 0, time = 100_000;
  const read: ProviderRead = async source => { calls++; return source === "clanker" ? ok({ rows: [launchCandidate(1)], next: none(), fetchedAtMs: 99_000 }) : err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() }); };
  const collection = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [fusion([10n])], execution, enumeration: "complete", fetchedAtMs: 98_000 }) }], read, { logger: silentLogger, now: () => time });
  const [a, b] = await Promise.all([collection({ scope }), collection({ scope })]);
  assert.deepEqual(a, b); assert.equal(calls, 2); assert.equal(a.kind, "ok");
  if (a.kind === "ok") { assert.equal(a.value.rows.length, 1); assert.equal(a.value.sources.find(s => s.source === "stocks")?.status, "unavailable"); }
  time += 100; assert.deepEqual(await collection({ scope }), a); assert.equal(calls, 2);
  assert.deepEqual(await collection({ scope: { ...scope, deploymentId: "unknown" } }), err({ code: "UNSUPPORTED_DEPLOYMENT" }));
});
test("invalid deployment manifests are typed failures", () => {
  assert.deepEqual(decodeDepositDeployment({ chainId: 31337 }, basePin), err({ code: "DEPLOYMENT_INVALID" }));
  const feeVault = (id: number) => ({ ...manifest, executionVersion: 5, issuanceModel: "clanker-vault",
    contracts: { ...manifest.contracts, factory: toBeHex(id, 20) } });
  const current = { ...feeVault(5), previousIndexDeployment: manifest };
  assert.equal(decodeDepositDeployment({ ...current, previousVaultDeployment: feeVault(6) }, basePin).kind, "ok");
  for (const prior of [current, feeVault(5), manifest, { ...feeVault(6), chainId: 8453 },
    { ...feeVault(6), contracts: manifest.contracts }, { ...feeVault(6), previousVaultDeployment: feeVault(7) }]) {
    assert.deepEqual(decodeDepositDeployment({ ...current, previousVaultDeployment: prior }, basePin), err({ code: "DEPLOYMENT_INVALID" }));
  }
});

import { Block, Interface, JsonRpcProvider, Log, Network, toBeHex, ZeroAddress, type BlockTag, type TransactionRequest } from "ethers";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { parseIndexDeployment } from "../../../packages/fusion-read/src/indexDeployment.ts";
import { createFusionReader } from "../../../backend/src/assets/fusion.ts";
const factoryAddress = "0x2222222222222222222222222222222222222222", executorAddress = "0x3333333333333333333333333333333333333333";
const settlement = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
class RegistryProvider extends JsonRpcProvider {
  pinned: unknown[] = [];
  shares = [address];
  replaced = false;
  factory = new Interface(INDEX_FACTORY_ABI);
  vault = new Interface(INDEX_VAULT_ABI);
  constructor() { super("http://unused.invalid"); }
  override async getNetwork() { return new Network("fixture", 31337); }
  hash(height: number) { return height === 25 ? block.hash : toBeHex(height, 32); }
  override async getBlock(tag: BlockTag) {
    const height = tag === "latest" ? 24 + this.shares.length : Number(tag);
    return new Block({ number: height, hash: this.replaced && tag === 25 ? `0x${"cd".repeat(32)}` : this.hash(height), timestamp: 75 + height, parentHash: block.hash, parentBeaconBlockRoot: null, nonce: "0x0000000000000000", difficulty: 0n, gasLimit: 1n, gasUsed: 0n, stateRoot: block.hash, receiptsRoot: block.hash, miner: address, prevRandao: block.hash, extraData: "0x", baseFeePerGas: 1n, transactions: [] }, this);
  }
  override async getLogs(filter: Parameters<JsonRpcProvider["getLogs"]>[0]) {
    const event = this.factory.getEvent("PortfolioCreated"); assert.ok(event);
    const start = "fromBlock" in filter ? Number(filter.fromBlock) : 25;
    return this.shares.flatMap((share, index) => {
      const height = 25 + index;
      if (height < start) return [];
      const encoded = this.factory.encodeEventLog(event, [address, share, share, 10n ** 18n, 10_000_000n]);
      return [new Log({ address: factoryAddress, blockHash: this.hash(height), blockNumber: height, data: encoded.data, topics: encoded.topics,
        transactionHash: this.hash(height), transactionIndex: 0, index: 0, removed: false }, this)];
    }).reverse();
  }
  override async call(tx: TransactionRequest) {
    this.pinned.push(tx.blockTag);
    const iface = String(tx.to).toLowerCase() === factoryAddress ? this.factory : this.vault;
    const parsed = iface.parseTransaction({ data: String(tx.data) }); assert.ok(parsed);
    if (parsed.name === "vaultOf") return iface.encodeFunctionResult(parsed.name, [parsed.args[0]]);
    if (parsed.name === "symbol" && this.shares.length > 1) {
      const number = this.shares.indexOf(String(tx.to).toLowerCase()) + 1;
      return iface.encodeFunctionResult(parsed.name, ["BASK" + String(number).padStart(3, "0")]);
    }
    const values: Record<string, unknown> = { issuanceModel: "deposit", executionVersion: 2n, implementation: address, settlementToken: settlement, executor: executorAddress, isVault: true,
      name: "Onchain", symbol: "ON", metadataURI: "data:application/json," + encodeURIComponent(JSON.stringify({ image: "/demo-images/" + "a".repeat(64) + ".png" })), creator: address, totalSupply: 2n * 10n ** 18n, constituents: [settlement], factory: factoryAddress, collateralBalance: 100_000_000n };
    return iface.encodeFunctionResult(parsed.name, [values[parsed.name]]);
  }
}
const manifest = { schemaVersion: 1 as const, issuanceModel: "deposit" as const, executionVersion: 2 as const, chainId: 31337 as const, settlementToken: settlement, deploymentBlock: 25, contracts: { factory: factoryAddress, implementation: address, executor: executorAddress } } as const;
test("registry adapter pins every contract read, isolates fork identity, and rejects replaced block", async () => {
  const provider = new RegistryProvider();
  try {
    const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now: () => 100_000 });
    const registered = await read(undefined, "registry");
    assert.equal(registered.kind, "ok");
    assert.equal(registered.value.rows[0].valuation.primary.status, "unavailable");
    assert.deepEqual(registered.value.rows[0].metadata.image, { kind: "some", value: "/demo-images/" + "a".repeat(64) + ".png" });
    const brokenImage = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now: () => 100_000,
      images: async () => { throw new Error("Unavailable metadata"); } });
    const fallback = await brokenImage(undefined, "registry");
    assert.equal(fallback.kind, "ok");
    assert.deepEqual(fallback.value.rows[0].metadata.image, none());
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

test("bounded deposit valuation reaches older vaults while registration continues newest first", async t => {
  const provider = new RegistryProvider();
  t.after(() => provider.destroy());
  provider.shares = Array.from({ length: 12 }, (_, i) => toBeHex(i + 1, 20));
  let gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), pendingImages = 4;
  t.after(() => gate.resolve());
  const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now: () => 200_000, images: async () => {
    // Hold exactly the four valuation workers; registry metadata stays independent.
    // Deadline behavior is covered separately and is not this test's clock.
    if (pendingImages > 0) {
      if (--pendingImages === 0) started.resolve();
      await gate.promise;
    }
    return none();
  } });
  const valued = new Set<string>();
  for (let pass = 0; pass < 4; pass++) {
    const budget = new AbortController();
    const pricing = read(budget.signal, "metrics");
    await started.promise;
    // New logs are prepended to the registry while four market reads are in flight.
    if (pass === 0) provider.shares.push(...[13, 14, 15, 16].map(i => toBeHex(i, 20)));
    const live = await read(undefined, "registry");
    assert.equal(live.kind, "ok");
    assert.equal(live.value.enumeration, "complete");
    assert.deepEqual(live.value.rows.map(row => row.identity.address.toLowerCase()), [...provider.shares].reverse());
    budget.abort();
    gate.resolve();
    const result = await pricing;
    assert.equal(result.kind, "ok");
    assert.equal(result.value.enumeration, "partial");
    assert.equal(result.value.rows.length, 4);
    for (const row of result.value.rows) {
      assert.equal(row.valuation.primary.status, "available");
      const key = row.identity.address.toLowerCase();
      assert.deepEqual(result.value.registrationPositions?.get(key), live.value.registrationPositions?.get(key));
      valued.add(key);
    }
    if (pass === 2) assert.deepEqual(valued, new Set(provider.shares.slice(0, 12)));
    gate = Promise.withResolvers<void>();
    started = Promise.withResolvers<void>();
    pendingImages = 4;
  }
  assert.deepEqual(valued, new Set(provider.shares));
});

test("stalled metadata does not hold registry identities or completed valuations", async t => {
  const provider = new RegistryProvider();
  t.after(() => provider.destroy());
  provider.shares = [toBeHex(1, 20)];
  const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now: () => 200_000, images: () => new Promise(() => undefined) });
  for (const phase of ["registry", "metrics"] as const) {
    const result = await read(undefined, phase);
    assert.equal(result.kind, "ok");
    assert.equal(result.value.enumeration, "complete");
    assert.equal(result.value.rows.length, 1);
    assert.deepEqual(result.value.rows[0].metadata.image, none());
    assert.equal(result.value.rows[0].valuation.primary.status, phase === "metrics" ? "available" : "unavailable");
  }
});

test("a final wave interrupted mid-read gets a fresh deposit valuation budget", async t => {
  let budget = new AbortController(), starts = 0;
  const provider = new class extends RegistryProvider {
    override async call(tx: TransactionRequest) {
      if (String(tx.to).toLowerCase() === factoryAddress &&
          this.factory.parseTransaction({ data: String(tx.data) })?.name === "isVault" && ++starts === 5) budget.abort();
      return super.call(tx);
    }
  }();
  t.after(() => provider.destroy());
  provider.shares = Array.from({ length: 8 }, (_, i) => toBeHex(i + 1, 20));
  const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now: () => 200_000 });
  const valued = new Set<string>();
  for (let pass = 0; pass < 2; pass++) {
    starts = 0;
    budget = new AbortController();
    const result = await read(budget.signal, "metrics");
    assert.equal(result.kind, "ok");
    assert.equal(result.value.enumeration, "partial");
    assert.equal(result.value.rows.length, 4);
    for (const row of result.value.rows) valued.add(row.identity.address.toLowerCase());
  }
  assert.deepEqual(valued, new Set(provider.shares));
});

test("a deposit vault that can't be read or valued leaves the answer partial and logs why, once per pass", async t => {
  const shares = [1, 2, 3].map(i => toBeHex(i, 20));
  let failing = true;
  const provider = new class extends RegistryProvider {
    override async call(tx: TransactionRequest) {
      const to = String(tx.to).toLowerCase();
      if (failing && to === factoryAddress) {
        const parsed = this.factory.parseTransaction({ data: String(tx.data) });
        if (parsed?.name === "isVault" && String(parsed.args[0]).toLowerCase() === shares[0]) return this.factory.encodeFunctionResult("isVault", [false]);
      }
      if (failing && to === shares[1] && this.vault.parseTransaction({ data: String(tx.data) })?.name === "totalSupply") throw new Error("supply read failed");
      return super.call(tx);
    }
  }();
  t.after(() => provider.destroy());
  provider.shares = shares;
  const { logger, lines } = recordedLog();
  const read = createFusionReader(manifest, provider, { pin: basePin, logger, now: () => 200_000 });
  const result = await read(undefined, "metrics");
  assert.equal(result.kind, "ok");
  assert.equal(result.value.enumeration, "partial");
  assert.deepEqual(result.value.rows.map(row => [row.identity.address.toLowerCase(), row.valuation.primary.status]),
    [[shares[1], "unavailable"], [shares[2], "available"]]);
  assert.deepEqual(lines.map(({ level, event, factory, count }) => ({ level, event, factory, count })),
    [{ level: "warn", event: "catalog.fusion.partial", factory: factoryAddress, count: 2 }]);
  assert.ok(lines[0].vault === shares[0] || lines[0].vault === shares[1]);
  failing = false;
  assert.equal((await read(undefined, "metrics")).kind, "ok");
  assert.equal(lines.length, 1);
});

test("an exhausted valuation budget is not logged as a failure", async t => {
  const provider = new RegistryProvider();
  t.after(() => provider.destroy());
  provider.shares = Array.from({ length: 8 }, (_, i) => toBeHex(i + 1, 20));
  const budget = new AbortController();
  const { logger, lines } = recordedLog();
  const read = createFusionReader(manifest, provider, { pin: basePin, logger, now: () => 200_000,
    images: async () => { budget.abort(); return none(); } });
  const result = await read(budget.signal, "metrics");
  assert.equal(result.kind, "ok");
  assert.equal(result.value.enumeration, "partial");
  assert.deepEqual(lines, []);
});

test("a fusion read that fails answers RPC_UNAVAILABLE and logs its cause", async t => {
  const provider = new class extends RegistryProvider {
    override async getNetwork(): Promise<Network> { throw new Error("connection refused"); }
  }();
  t.after(() => provider.destroy());
  const { logger, lines } = recordedLog();
  assert.deepEqual(await createFusionReader(manifest, provider, { pin: basePin, logger })(), err({ code: "RPC_UNAVAILABLE" }));
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].level, lines[0].event, lines[0].factory], ["warn", "catalog.fusion.failed", factoryAddress]);
  assert.match(JSON.stringify(lines[0].error), /connection refused/);
});

test("deposit Newest leads with BASK096, preserves accepted pages and signals the next registration", async t => {
  const provider = new RegistryProvider();
  t.after(() => provider.destroy());
  provider.shares = Array.from({ length: 96 }, (_, i) => toBeHex(i + 1, 20));
  let time = 200_000;
  const now = () => time;
  const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now });
  const initial = await read(undefined, "registry");
  assert.equal(initial.kind, "ok");
  const scope = { chainId: 8453 as const, deploymentId: factoryAddress };
  const collection = createAssetCollection([{ ...scope, execution: initial.value.execution, fusion: signal => read(signal, "registry") }],
    async () => ok({ rows: [], next: none(), fetchedAtMs: now() }), { logger: silentLogger, now });
  const service = createAssetLoadServiceV2(collection, { logger: silentLogger, now });
  const load = async (request: unknown) => {
    const decoded = decodeAssetLoadHttpResponseV2(await service(request));
    assert.equal(decoded.kind, "ok");
    assert.equal(decoded.value.status, 200);
    return decoded.value.body;
  };
  const defaults = assetDestinationQuery(scope, "discover");
  const query = defaults;
  const old = await load({ version: 2, kind: "query", query });
  assert.equal(old.kind, "query");
  const { pages, snapshotId, orderRevision, dataRevision } = old.snapshot;
  assert.deepEqual(pages.map(page => page.rows.length), [50, 46]);
  assert.equal(pages[0].rows[0].metadata.symbol, "BASK096");
  assert.deepEqual(pages.flatMap(page => page.rows.map(row => row.identity.address.toLowerCase())), [...provider.shares].reverse());
  const original = await load({ version: 2, kind: "query", query: { ...defaults, sort: "interleaved-discovery" } });
  assert.equal(original.kind, "query");
  assert.equal(original.snapshot.pages[0].rows[0].metadata.symbol, "BASK001");
  const filtered = await load({ version: 2, kind: "query", query: { ...query, filters: { ...query.filters, search: "bask09" } } });
  assert.equal(filtered.kind, "query");
  assert.equal(filtered.snapshot.pages[0].rows.length, 7);
  assert.equal(filtered.snapshot.pages[0].rows[0].metadata.symbol, "BASK096");
  provider.shares.push(toBeHex(97, 20));
  time += 5_000;
  const check = await load({ version: 2, kind: "check", query, snapshotId, orderRevision, dataRevision, addresses: [provider.shares[95]] });
  assert.equal(check.kind, "check");
  assert.equal(check.status, "replacement");
  const replay = await load({ version: 2, kind: "continue", query, snapshotId, cursor: pages[1].cursor, count: 1 });
  assert.equal(replay.kind, "continue");
  assert.deepEqual(replay.snapshot.pages, [pages[1]]);
  const refreshed = await load({ version: 2, kind: "refresh", query, anchors: [] });
  assert.equal(refreshed.kind, "refresh");
  assert.equal(refreshed.snapshot.pages[0].rows[0].metadata.symbol, "BASK097");
});

test("collection starts independent sources together and bounds a hung registry while retaining provider rows", async () => {
  const calls: string[] = [];
  const keepAlive = setTimeout(() => undefined, 1000);
  try {
    const collection = createAssetCollection([{ ...scope, execution, fusion: async signal => {
      calls.push("fusion"); assert.ok(signal); return new Promise(() => undefined);
    } }], async source => {
      calls.push(source);
      return ok({ rows: source === "clanker" ? [launchCandidate(1)] : [], next: none(), fetchedAtMs: 100_000 });
    }, { logger: silentLogger, now: () => 100_000, budgets: { scanMs: 10, deadlineMs: 30 } });
    const started = performance.now();
    const result = await collection({ scope });
    assert.ok(performance.now() - started < 500);
    assert.deepEqual(calls.sort(), ["clanker", "fusion", "stocks"]);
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
    if (source !== "clanker") return ok({ rows: [], next: none(), fetchedAtMs: 100_000 });
    pages++;
    await new Promise(resolve => setTimeout(resolve, 20));
    return ok({ rows: [launchCandidate(1)], next: { kind: "some", value: "next" }, fetchedAtMs: 100_000 });
  }, { logger: silentLogger, now: () => 100_000, budgets: { scanMs: 5, deadlineMs: 100 } });
  const result = await collection({ scope });
  assert.equal(pages, 1);
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") {
    assert.equal(result.value.rows.length, 1);
    assert.equal(result.value.sources.find(source => source.source === "clanker")?.enumeration, "partial");
  }
});

test("duplicate metric selection preserves complete coverage over a newer partial observation", () => {
  const complete = normalizeCatalog(launchCandidate(1).row, scope.deploymentId, execution);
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
    async () => ok({ rows: [], next: none(), fetchedAtMs: 100_000 }), { logger: silentLogger, now: () => 100_000 });
  const result = await collection({ scope }); assert.equal(result.kind, "ok");
  const { createAssetLoadService } = await import("../../../backend/src/assets/load.ts");
  const loaded = await createAssetLoadService(collection, () => 100_000)({ kind: "initial", query: { view: "discover", scope, filters: { search: "", sources: ["fusion"] }, sort: "name" } });
  assert.equal(loaded.status, 200);
});

test("failed refresh retains stale provider observations and expires the bounded fallback", async () => {
  let time = 100_000, failed = false;
  const collection = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: time }) }], async source => {
    if (failed) return err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() });
    return ok({ rows: source === "clanker" ? [launchCandidate(1)] : [], next: none(), fetchedAtMs: time });
  }, { logger: silentLogger, now: () => time });
  const first = await collection({ scope }); assert.equal(first.kind, "ok");
  failed = true; time += 31_000;
  const fallback = await collection({ scope }); assert.equal(fallback.kind, "ok");
  if (first.kind === "ok" && fallback.kind === "ok") {
    const before = first.value.rows[0].valuation.primary, after = fallback.value.rows[0].valuation.primary;
    assert.equal(after.status, "stale");
    if (before.status === "available" && after.status === "stale") {
      assert.deepEqual(after.context, before.context); assert.deepEqual(after.value, before.value);
    }
    assert.equal(fallback.value.sources.find(source => source.source === "clanker")?.status, "stale");
    assert.equal(fallback.value.sources.find(source => source.source === "clanker")?.enumeration, "partial");
  }
  time += 300_000;
  const expired = await collection({ scope }); assert.equal(expired.kind, "ok");
  if (expired.kind === "ok") assert.equal(expired.value.rows.length, 0);
});

test("cache hits validate canonical Fusion blocks and rebuild without orphaned observations", async () => {
  let reads = 0, checks = 0, replaced = false;
  const collection = createAssetCollection([{ ...scope, execution,
    fusion: async () => { reads++; return replaced ? err({ code: "BLOCK_REPLACED" }) : ok({ rows: [fusion([10n])], execution, enumeration: "complete", fetchedAtMs: 100_000 }); },
    validateFusion: async value => { checks++; assert.equal(value.rows.length, 1); return !replaced; },
  }], async source => ok({ rows: source === "clanker" ? [launchCandidate(2)] : [], next: none(), fetchedAtMs: 100_000 }), { logger: silentLogger, now: () => 100_000 });
  assert.equal((await collection({ scope })).kind, "ok");
  assert.equal((await collection({ scope })).kind, "ok");
  assert.equal(reads, 1); assert.equal(checks, 1);
  replaced = true;
  const rebuilt = await collection({ scope }); assert.equal(rebuilt.kind, "ok");
  assert.equal(reads, 2); assert.equal(checks, 2);
  if (rebuilt.kind === "ok") {
    assert.equal(rebuilt.value.rows[0].classification, "token");
    assert.deepEqual(rebuilt.value.rows[0].provenance, ["clanker"]);
    assert.equal(rebuilt.value.sources.find(source => source.source === "fusion")?.status, "unavailable");
  }
});

test("Fusion refresh fallback requires canonical validation and keeps original block context", async () => {
  let time = 100_000, failed = false, valid = true;
  const collection = createAssetCollection([{ ...scope, execution,
    fusion: async () => failed ? err({ code: "RPC_UNAVAILABLE" }) : ok({ rows: [fusion([10n])], execution, enumeration: "complete", fetchedAtMs: 100_000 }),
    validateFusion: async () => valid,
  }], async () => ok({ rows: [], next: none(), fetchedAtMs: time }), { logger: silentLogger, now: () => time });
  const original = await collection({ scope }); assert.equal(original.kind, "ok");
  failed = true; time += 31_000;
  const retained = await collection({ scope }); assert.equal(retained.kind, "ok");
  if (retained.kind === "ok" && original.kind === "ok") {
    const before = original.value.rows[0].valuation.primary, after = retained.value.rows[0].valuation.primary;
    assert.equal(after.status, "stale");
    if (before.status === "available" && after.status === "stale") assert.deepEqual(after.context, before.context);
    assert.equal(retained.value.sources.find(source => source.source === "fusion")?.status, "stale");
  }
  valid = false;
  const rejected = await collection({ scope }); assert.equal(rejected.kind, "ok");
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
  const load = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: 100_000 }) }], read, { logger: silentLogger, now: () => 100_000 });
  const result = await load({ scope });
  if (result.kind !== "ok") assert.fail();
  assert.deepEqual(result.value.clankerRanking, [first.row.identity.address.toLowerCase(), second.row.identity.address.toLowerCase()]);
});

test("one local discovery scope pages both vault registries at the same head and retains factory ownership", async t => {
  const primary = toBeHex(555, 20), currentShare = toBeHex(999, 20);
  const provider = new class extends RegistryProvider {
    offline = false;
    override async getLogs(filter: Parameters<JsonRpcProvider["getLogs"]>[0]) {
      if (String(filter.address).toLowerCase() !== primary) return super.getLogs(filter);
      if ("fromBlock" in filter && Number(filter.fromBlock) > 120) return [];
      const event = this.factory.getEvent("PortfolioCreated");
      assert.ok(event);
      const log = this.factory.encodeEventLog(event, [address, currentShare, currentShare, 10n ** 18n, 1_000_000n]);
      return [new Log({ address: primary, blockHash: this.hash(120), blockNumber: 120, data: log.data, topics: log.topics,
        transactionHash: this.hash(120), transactionIndex: 1, index: 1, removed: false }, this)];
    }
    override async call(tx: TransactionRequest) {
      const target = String(tx.to).toLowerCase();
      if (target === factoryAddress && this.offline) throw new Error("Registry offline");
      if (target !== primary && target !== currentShare) return super.call(tx);
      this.pinned.push(tx.blockTag);
      const abi = target === primary ? this.factory : this.vault;
      const parsed = abi.parseTransaction({ data: String(tx.data) });
      assert.ok(parsed);
      const values: Record<string, unknown> = { issuanceModel: "clanker-vault", executionVersion: 5n,
        implementation: address, executor: executorAddress, settlementToken: settlement, isVault: true,
        vaultOf: currentShare, factory: primary, creator: address, name: "Current", symbol: "NEW" };
      return abi.encodeFunctionResult(parsed.name, [values[parsed.name]]);
    }
  }();
  t.after(() => provider.destroy());
  provider.shares = Array.from({ length: 96 }, (_, i) => toBeHex(i + 1, 20));
  const read = createFusionReader({ ...manifest, issuanceModel: "clanker-vault", executionVersion: 5,
    contracts: { ...manifest.contracts, factory: primary }, deploymentBlock: 120, previousIndexDeployment: manifest }, provider, { pin: basePin, logger: silentLogger });
  const registry = await read(undefined, "registry");
  assert.equal(registry.kind, "ok");
  assert.equal(registry.value.enumeration, "complete");
  assert.ok(provider.pinned.every(tag => tag === 120));
  const scope = { chainId: 8453 as const, deploymentId: primary };
  const collection = createAssetCollection([{ ...scope, execution: registry.value.execution, fusion: async () => registry }],
    async () => ok({ rows: [], next: none(), fetchedAtMs: 100_000 }), { logger: silentLogger });
  const load = createAssetLoadServiceV2(collection, { logger: silentLogger });
  const query = { ...assetDestinationQuery(scope, "discover"), sort: "newest" };
  const reply = decodeAssetLoadHttpResponseV2(await load({ version: 2, kind: "query", query }));
  assert.equal(reply.kind, "ok");
  assert.equal(reply.value.status, 200);
  assert.equal(reply.value.body.kind, "query");
  const pages = reply.value.body.snapshot.pages;
  assert.deepEqual(pages.map(page => page.rows.length), [50, 47]);
  const rows = pages.flatMap(page => page.rows);
  assert.equal(rows[0].metadata.symbol, "NEW");
  assert.equal(rows[1].metadata.symbol, "BASK096");
  assert.equal(new Set(rows.map(row => row.identity.address)).size, 97);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.extension.kind, "fusion");
    assert.equal(row.extension.factory, i === 0 ? primary : factoryAddress);
    assert.equal(row.capabilities.deploymentId, primary);
  }
  provider.offline = true;
  const partial = await read(undefined, "registry");
  assert.equal(partial.kind, "ok");
  assert.equal(partial.value.enumeration, "partial");
  assert.deepEqual(partial.value.rows.map(row => row.metadata.symbol), ["NEW"]);
});

test("unpriced collateral has no backing observation, while observed zero remains available", () => {
  const missing = fusion([undefined]).extension;
  const zero = fusion([0n]).extension;
  assert.equal(missing.kind === "fusion" && missing.backing.status, "unavailable");
  assert.equal(zero.kind === "fusion" && zero.backing.status, "available");
});

test("both vault versions check the compiled preview, policy, factory, launch cap and both funded caps at one block", async () => {
  for (const version of [5, 6] as const) {
    const { provider, state, manifest, head } = vaultFixture(version);
    const valid = { ...state };
    await verifyVaultWiring(provider, manifest, head);
    for (const patch of [
      { code: "0x" }, { code: state.code + "00" }, { factoryVersion: BigInt(11 - version) }, { launchCap: 5_000_001n },
      { implementation: address }, { executor: address }, { policy: 2n }, { verifier: ZeroAddress },
      { previewFactory: address }, { funder: ZeroAddress }, { chainId: 8453n },
      { allowance: 9_999_999n }, { allowance: 10_000_001n }, { balance: 9_999_999n },
    ]) {
      Object.assign(state, valid, patch);
      await assert.rejects(verifyVaultWiring(provider, manifest, head), VaultWiringError);
    }
    Object.assign(state, valid);
    await assert.rejects(verifyVaultWiring(provider, manifest, manifest.deploymentBlock - 1), VaultWiringError);
  }
});

test("V6 checks its allocator routes and the preview's copy of them", async () => {
  const { provider, state, manifest, head } = vaultFixture();
  assert(manifest.executionVersion === 6);
  const valid = { ...state };
  for (const patch of [{ previewVersion: 5n }, { previewHash: block.hash }, { routes: [...state.routes.slice(0, 6), [0, 1]] }]) {
    Object.assign(state, valid, patch);
    await assert.rejects(verifyVaultWiring(provider, manifest, head), VaultWiringError);
  }
  Object.assign(state, valid);
  await assert.rejects(verifyVaultWiring(provider, { ...manifest, routeConfigHash: block.hash }, head), /route configuration/);
});

test("a vault deployment names its preview exactly when it uses the indexed route policy", () => {
  const { manifest } = vaultFixture(5);
  assert.throws(() => parseIndexDeployment({ ...manifest, preview: undefined }), /Missing deployment address/);
  assert.throws(() => parseIndexDeployment({ ...manifest, routePolicyVersion: undefined }), /requires the local indexed vault factory/);
});

for (const version of [5, 6] as const)
test(`V${version} registry, approved Clanker identities and nested NAV use their owning factories and the indexed fork`, async () => {
  const { provider, manifest, state, oldFactory, oldShare, clanker } = vaultFixture(version);
  const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now: () => 100_000 });
  const registered = await read(undefined, "registry");
  assert.equal(registered.kind, "ok");
  const { execution, rows } = registered.value;
  assert.equal(execution.kind, "fork");
  assert.deepEqual(execution.forkBlock, pinnedBlock(basePin));
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.extension.kind, "fusion");
    assert.equal(row.extension.factory?.toLowerCase(), row.identity.address.toLowerCase() === oldShare
      ? oldFactory : manifest.contracts.factory.toLowerCase());
    assert.equal(row.valuation.primary.status, "unavailable");
  }
  const approved = approvedVaultClankerAssets(manifest, execution, provider);
  assert.deepEqual((await approved()).map(row => row.identity.address), [clanker]);
  const valued = await read(undefined, "metrics");
  assert.equal(valued.kind, "ok");
  assert.equal(valued.value.enumeration, "complete");
  // The child owns 7 USDC plus 1 in cash over two shares. The parent holds one child,
  // 3 USDC of stock and 0.5 in cash. No treasury credit belongs in either share price.
  assert.deepEqual(valued.value.rows.map(row => [row.metadata.symbol,
    row.valuation.primary.status === "available" && row.valuation.primary.value.amount]), [
    ["LEAF", "4.0"], ["MIX", "3.75"], ["FIVE", "4.0"],
  ]);
  state.liquidity = 0n;
  const partial = await read(undefined, "metrics");
  assert.equal(partial.kind, "ok");
  const parent = partial.value.rows.find(row => row.metadata.symbol === "MIX");
  assert.equal(parent?.valuation.primary.status, "unavailable");
  assert.equal(parent?.extension.kind, "fusion");
  assert.equal(parent.extension.backing.status, "available");
  assert.equal(parent.extension.backing.value.coverage, "partial");
});

for (const version of [5, 6] as const)
test(`a missing earlier registry remains partial while a mismatched V${version} primary cannot publish V5 history`, async () => {
  const { provider, manifest, state } = vaultFixture(version);
  const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger });
  state.priorVersion = 6n;
  const partial = await read(undefined, "registry");
  assert.equal(partial.kind, "ok");
  assert.equal(partial.value.enumeration, "partial");
  assert.deepEqual(partial.value.rows.map(row => row.metadata.symbol).sort(), ["LEAF", "MIX"]);
  state.priorVersion = 5n;
  state.launchCap = 0n;
  assert.deepEqual(await read(undefined, "registry"), err({ code: "RPC_INVALID_DATA" }));
  state.launchCap = 5_000_000n;
  state.factoryVersion = 0n;
  assert.deepEqual(await read(undefined, "registry"), err({ code: "RPC_INVALID_DATA" }));
  state.factoryVersion = BigInt(version);
  state.pin = block.hash;
  assert.deepEqual(await read(undefined, "registry"), err({ code: "RPC_INVALID_DATA" }));
});

test("deposit valuation gives priority to registered visible vaults while rotating older addresses", async t => {
  const provider = new RegistryProvider();
  t.after(() => provider.destroy());
  provider.shares = Array.from({ length: 12 }, (_, i) => toBeHex(i + 1, 20));
  let budget = new AbortController();
  const read = createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger, now: () => 200_000, images: async () => {
    budget.abort();
    return none();
  } });
  const visible = provider.shares.slice(0, 3);
  for (const index of [11, 10]) {
    budget = new AbortController();
    const result = await read(budget.signal, "metrics", [toBeHex(999, 20), ...visible]);
    assert.equal(result.kind, "ok");
    assert.deepEqual(result.value.rows.map(row => row.identity.address.toLowerCase()), [...visible, provider.shares[index]]);
  }
});

test("provider rollback filters fresh and buffered rows, bypassing cached results after a trade", async () => {
  const launch = launchCandidate(1);
  const addresses = [1, 2, 3].map(i => "0x" + String(i).repeat(40));
  const rows = addresses.map(token => ({ ...launch, row: { ...launch.row, identity: { ...launch.row.identity, address: token } } }));
  let current = { block: some(block), addresses: addresses.slice(1) };
  const service = createCatalogService(async () => ok({ rows, fetchedAtMs: 100, next: none() }), Date.now, async () => current);
  const query = { sources: ["clanker"], search: "", sort: "newest", pageSize: 1, cursor: none<string>() } as const;
  const first = await service({ ...query, sources: ["clanker"] });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.page.rows.map(row => row.identity.address), [addresses[1]]);
  current = { block: some({ ...block, hash: "0x" + "ad".repeat(32) }), addresses: [] };
  assert.equal((await service({ ...query, sources: ["clanker"], cursor: first.body.page.nextCursor })).status, 409);
  const empty = await service({ ...query, sources: ["clanker"] });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.page.rows, []);
});
