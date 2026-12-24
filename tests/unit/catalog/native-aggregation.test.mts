import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { Block, Interface, JsonRpcProvider, Log, Network, encodeBytes32String, formatUnits, id, toBeHex, ZeroAddress, type BlockTag, type TransactionRequest } from "ethers";
import { NATIVE_FACTORY_ABI, NATIVE_VAULT_ABI, EXECUTOR_ABI } from "../../../packages/fusion-read/src/nativeAbi.ts";
import { basePin } from "../../helpers/backend-settings.mts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { decodeReadDeployments, loadReadDeployments, type NativeDeployment } from "../../../backend/src/assets/deployment.ts";
import { createNativeFusionReader, projectNative } from "../../../backend/src/assets/native.ts";
import { createAssetCollection } from "../../../backend/src/assets/collection.ts";
import { createAssetLoadService } from "../../../backend/src/assets/load.ts";
import { decodeCandidate } from "../../../backend/src/catalog/providers.ts";
import { none, ok, some } from "@fusion/catalog-contracts";
const a = (digit: string): `0x${string}` => `0x${digit.repeat(40)}`;
const token = a("1"), vault = a("2"), factory = a("3"), impl = a("4"), adapter = a("5"), executor = a("6"), guard = a("7"), custody = a("8"), manager = a("9");
const hash = `0x${"ab".repeat(32)}`, quote = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const manifest: NativeDeployment = { venue: "clanker", chainId: 31337, settlementToken: quote, maxSupply: String(100n * 10n ** 18n), deploymentBlock: 25,
  contracts: { factory, implementation: impl, adapter, executor, guard, inventory: custody }, native: { poolManager: manager } };
const extra = ["function contractURI() view returns(string)", "function metadataUri() view returns(string)", "function manager() view returns(address)", "function poolManager() view returns(address)", "function venue() view returns(bytes32)", "function name() view returns(string)", "function symbol() view returns(string)", "function decimals() view returns(uint8)", "function totalSupply() view returns(uint256)"];
class NativeProvider extends JsonRpcProvider {
  launches = [{ token, vault, transactionIndex: 0, index: 0 }];
  headers = 0;
  supplyCap = BigInt(manifest.maxSupply);
  spotSqrtPriceX96: bigint | undefined;
  calls: unknown[] = []; replaced = false; wrongVault = false; partial = false; cycle = false; stock = false;
  iface = new Interface([...NATIVE_FACTORY_ABI, ...NATIVE_VAULT_ABI, ...EXECUTOR_ABI, ...extra, "function extsload(bytes32[]) view returns(bytes32[])"]);
  constructor() { super("http://unused.invalid"); }
  override async getNetwork() { return new Network("fixture", 31337); }
  override async getBlock(tag: BlockTag) {
    this.headers++;
    return new Block({ number: 25, hash: this.replaced && tag === 25 ? `0x${"cd".repeat(32)}` : hash, timestamp: 100, parentHash: hash, parentBeaconBlockRoot: null, nonce: "0x0000000000000000", difficulty: 0n, gasLimit: 1n, gasUsed: 0n, stateRoot: hash, receiptsRoot: hash, miner: token, prevRandao: hash, extraData: "0x", baseFeePerGas: 1n, transactions: [] }, this);
  }
  override async getCode() { return "0x01"; }
  override async getLogs() {
    const event = this.iface.getEvent("PortfolioLaunched"); assert.ok(event);
    return this.launches.map(launch => {
      const encoded = this.iface.encodeEventLog(event, [token, launch.vault, launch.token, hash, 2n * 10n ** 18n, 0n, encodeBytes32String("CLANKER_V5")]);
      return new Log({ address: factory, blockHash: hash, blockNumber: 25, data: encoded.data, topics: encoded.topics,
        transactionHash: toBeHex(launch.transactionIndex + 1, 32), transactionIndex: launch.transactionIndex, index: launch.index, removed: false }, this);
    });
  }
  override async call(tx: TransactionRequest) {
    this.calls.push(tx.blockTag);
    const parsed = this.iface.parseTransaction({ data: String(tx.data) }); assert.ok(parsed);
    const values: Record<string, unknown> = { contractURI: "data:application/json," + encodeURIComponent(JSON.stringify({ image: "https://images.example.com/native.png" })), metadataUri: "", implementation: impl, launchAdapter: adapter, executor, settlementToken: quote, maxSupply: this.supplyCap,
      priceGuard: guard, inventoryCustody: custody, manager: this.stock ? "0x498581fF718922c3f8e6A244956aF099B2652b2b" : manager, poolManager: this.stock ? "0x498581fF718922c3f8e6A244956aF099B2652b2b" : manager, venue: encodeBytes32String("CLANKER_V5"),
      isVault: true, vaultOf: this.wrongVault || parsed.name !== "vaultOf" ? ZeroAddress : this.launches.find(l => l.token === String(parsed.args[0]).toLowerCase())?.vault ?? ZeroAddress,
      token: this.launches.find(l => l.vault === String(tx.to).toLowerCase())?.token, factory, funded: true, creator: token,
      constituents: this.cycle ? [token] : (this.partial || this.stock) ? [quote, a("a")] : [quote], outstandingSupply: 2n * 10n ** 18n, inventory: this.supplyCap - 2n * 10n ** 18n,
      accumulationCash: 5_000_000n, retirementCash: 2_000_000n, name: "Native", symbol: "N", decimals: 18n, totalSupply: this.supplyCap, collateralBalance: 100_000_000n };
    if (parsed.name === "route") return this.iface.encodeFunctionResult(parsed.name, [[]]);
    if (parsed.name === "validateRoute") return this.iface.encodeFunctionResult(parsed.name, []);
    if (parsed.name === "extsload" && (this.stock || this.spotSqrtPriceX96 !== undefined))
      return this.iface.encodeFunctionResult(parsed.name, [Array.from(parsed.args[0], (_, i) => toBeHex(i % 2 === 0 ? this.spotSqrtPriceX96 ?? 2n ** 96n : 1n, 32))]);
    if (parsed.name === "pendingRevenue") return this.iface.encodeFunctionResult(parsed.name, [99n, 1_000_000n, 2_000_000n]);
    if (parsed.name === "pool") return this.iface.encodeFunctionResult(parsed.name, [token, quote, 3000n, 60n, ZeroAddress]);
    if (!(parsed.name in values)) throw new Error("fixture missing call " + parsed.name);
    return this.iface.encodeFunctionResult(parsed.name, [values[parsed.name]]);
  }
}
test("native manifest accepts supported and legacy read scopes, rejects invalid deposit models", () => {
  assert.equal(decodeReadDeployments(manifest, basePin).kind, "ok");
  assert.equal(decodeReadDeployments({ ...manifest, venue: "bankr" }, basePin).kind, "error");
  assert.equal(decodeReadDeployments({ schemaVersion: 2, defaultVenue: "clanker", deployments: { clanker: manifest } }, basePin).kind, "ok");
  assert.equal(decodeReadDeployments({ ...manifest, issuanceModel: "native" }, basePin).kind, "error");
  assert.equal(decodeReadDeployments({ ...manifest, contracts: { ...manifest.contracts, factory: ZeroAddress } }, basePin).kind, "error");
});
test("native public reader preserves cash split, separate NAV, block and legacy read boundary", async () => {
  const provider = new NativeProvider();
  try {
    const read = createNativeFusionReader(manifest, provider, { logger: silentLogger, now: () => 100_000 });
    const result = await read(); assert.equal(result.kind, "ok");
    if (result.kind !== "ok") return;
    assert.equal(result.value.rows.length, 1);
    assert.deepEqual(result.value.rows[0].metadata.image, { kind: "some", value: "https://images.example.com/native.png" });
    const row = result.value.rows[0];
    assert.equal(row.execution.kind, "fork"); assert.equal(row.valuation.primary.status, "unavailable");
    const nav = row.valuation.alternatives[0]; assert.equal(nav.status, "available");
    if (nav.status === "available") assert.equal(nav.value.amount, "55.0");
    assert.ok(provider.calls.every(tag => tag === 25));
    provider.replaced = true;
    assert.deepEqual(await read(), { kind: "error", error: { code: "BLOCK_REPLACED" } });
  } finally { provider.destroy(); }
});
test("invalid registry rows are omitted and cyclic/unpriced backing is partial without fabricated NAV", async () => {
  const provider = new NativeProvider();
  try {
    const read = createNativeFusionReader(manifest, provider, { logger: silentLogger });
    provider.wrongVault = true;
    const invalid = await read(); assert.equal(invalid.kind, "ok");
    if (invalid.kind === "ok") { assert.equal(invalid.value.rows.length, 0); assert.equal(invalid.value.enumeration, "partial"); }
    provider.wrongVault = false;
    for (const mode of ["partial", "cycle"] as const) {
      provider[mode] = true;
      const result = await read(); assert.equal(result.kind, "ok");
      if (result.kind === "ok") {
        assert.equal(result.value.rows.length, 1); assert.equal(result.value.rows[0].valuation.alternatives[0].status, "unavailable");
        const extension = result.value.rows[0].extension;
        if (extension.kind === "fusion" && extension.backing.status === "available") assert.equal(extension.backing.value.coverage, "partial");
      }
      provider[mode] = false;
    }
  } finally { provider.destroy(); }
});
test("a native vault with a wrong binding is logged with its factory, and a failed read with its cause", async t => {
  const provider = new NativeProvider();
  t.after(() => provider.destroy());
  // Price the share's own pool, so the binding is the only failure in the pass.
  provider.spotSqrtPriceX96 = 2n ** 64n;
  const { logger, lines } = recordedLog();
  const read = createNativeFusionReader(manifest, provider, { logger });
  assert.equal((await read()).kind, "ok");
  assert.equal(lines.length, 0);
  provider.wrongVault = true;
  const partial = await read();
  assert.equal(partial.kind, "ok");
  assert.equal(partial.value.enumeration, "partial");
  assert.deepEqual(lines, [{ level: "warn", event: "catalog.fusion.partial", factory, count: 1, vault, error: "{ code: 'RPC_INVALID_DATA' }" }]);
  provider.getNetwork = async () => { throw new Error("connection refused"); };
  assert.deepEqual(await read(), { kind: "error", error: { code: "RPC_UNAVAILABLE" } });
  assert.deepEqual([lines[1].level, lines[1].event, lines[1].factory], ["warn", "catalog.fusion.failed", factory]);
  assert.match(JSON.stringify(lines[1].error), /connection refused/);
});
test("native spot supply uses total token supply and retains distinct backing NAV", () => {
  const row = projectNative({ address: token, creator: token, name: "N", symbol: "N", supply: 2n * 10n ** 18n, totalSupply: 100n * 10n ** 18n,
    spot: 3_000_000n, backing: { amount: 100_000_000n, valued: 1, total: 1 }, block: { number: 25, hash, timestamp: 100 }, fetchedAtMs: 100_000, execution: { kind: "source-chain" }, deploymentId: factory });
  if (row.valuation.primary.status === "available") assert.equal(row.valuation.primary.value.amount, "3.0");
  if (row.supplyValue.status === "available") { assert.equal(row.supplyValue.value.basis, "total-supply"); assert.equal(row.supplyValue.value.amount, "300.0"); }
  const nav = row.valuation.alternatives[0]; if (nav.status === "available") assert.equal(nav.value.amount, "50.0");
});

test("native fractional USDC spot and backing NAV remain positive before large supply valuation", () => {
  const totalSupply = 100_000_000_000n * 10n ** 18n;
  const row = projectNative({ address: token, creator: token, name: "N", symbol: "N",
    supply: 100_000_000n * 10n ** 18n, totalSupply, spot: { n: 1n, d: 1000n },
    backing: { amount: 100_000n, valued: 1, total: 1 }, block: { number: 25, hash, timestamp: 100 },
    fetchedAtMs: 100_000, execution: { kind: "source-chain" }, deploymentId: factory });
  const primary = row.valuation.primary, supply = row.supplyValue, nav = row.valuation.alternatives[0];
  assert(primary.status === "available" && supply.status === "available" && nav.status === "available");
  assert.equal(primary.value.amount, "0.000000001");
  assert.equal(primary.value.basis, "market-price");
  assert.equal(supply.value.amount, "100.0");
  assert.equal(supply.value.basis, "total-supply");
  assert(supply.value.basis === "total-supply");
  assert.equal(supply.value.supply.raw, String(totalSupply));
  assert.equal(nav.value.amount, "0.000000001");
  assert.equal(nav.value.basis, "nav-per-share");
});

test("native reader carries exact pool ratio through unit and total supply transport formatting", async t => {
  const provider = new NativeProvider();
  t.after(() => provider.destroy());
  const sqrtPriceX96 = 2n ** 64n;
  provider.spotSqrtPriceX96 = sqrtPriceX96;
  provider.supplyCap = 100_000_000_000n * 10n ** 18n;
  const result = await createNativeFusionReader({ ...manifest, maxSupply: String(provider.supplyCap) }, provider, { logger: silentLogger, now: () => 100_000 })();
  assert.equal(result.kind, "ok");
  if (result.kind !== "ok") return;
  assert.equal(result.value.rows.length, 1);
  const row = result.value.rows[0], primary = row.valuation.primary, supply = row.supplyValue;
  assert(primary.status === "available" && supply.status === "available");
  // The fixture orders share as currency0 and six-decimal USDC as currency1.
  // Independently project the raw square-price ratio at the transport boundary.
  const square = sqrtPriceX96 ** 2n, denominator = 2n ** 192n;
  const priceUnits18 = square * 10n ** 30n / denominator;
  const supplyUnits18 = square * provider.supplyCap * 10n ** 12n / denominator;
  assert(priceUnits18 > 0n && priceUnits18 < 10n ** 12n, "The positive share price is below one micro-USDC");
  assert(supplyUnits18 > priceUnits18 * provider.supplyCap / 10n ** 18n,
    "Supply valuation must retain precision beyond the displayed unit price");
  assert.equal(primary.value.amount, formatUnits(priceUnits18, 18));
  assert.equal(supply.value.amount, formatUnits(supplyUnits18, 18));
  assert.equal(primary.value.basis, "market-price");
  assert.equal(supply.value.basis, "total-supply");
  assert.deepEqual(primary.context.block, some({ number: "25", hash }));
  assert.ok(provider.calls.every(tag => tag === 25));
});

test("native route-less reviewed constituent retains registered pool valuation", async () => {
  const provider = new NativeProvider(); provider.stock = true;
  try {
    const deployment: NativeDeployment = { ...manifest, native: { poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b" as const }, assets: [{ address: a("a"), assetClass: "stock" as const, issuer: "Fixture", exactTransferReviewed: true,
      routes: [{ currency0: quote, currency1: a("a"), hooks: ZeroAddress as `0x${string}`, fee: 3000, tickSpacing: 60 }] }] };
    const result = await createNativeFusionReader(deployment, provider, { logger: silentLogger })();
    assert.equal(result.kind, "ok"); if (result.kind !== "ok") return;
    assert.equal(result.value.rows.length, 1);
    const nav = result.value.rows[0].valuation.alternatives[0]; assert.equal(nav.status, "available");
    if (nav.status === "available") assert.equal(nav.value.amount, "105.0");
  } finally { provider.destroy(); }
});

test("native registry rows reach public discover and picker load at one cached revision", async () => {
  const provider = new NativeProvider();
  try {
    const fusion = createNativeFusionReader(manifest, provider, { logger: silentLogger, now: () => 100_000 }), initial = await fusion();
    assert.equal(initial.kind, "ok"); if (initial.kind !== "ok") return;
    const collection = createAssetCollection([{ deploymentId: factory, chainId: 8453, execution: initial.value.execution, fusion }], async () => ok({ rows: [], next: none(), fetchedAtMs: 100_000 }), { logger: silentLogger, now: () => 100_000 });
    const load = createAssetLoadService(collection, () => 100_000);
    const query = { scope: { chainId: 8453, deploymentId: factory }, filters: { sources: ["fusion"], search: "" }, sort: "interleaved-discovery" };
    const discover = await load({ kind: "initial", query: { ...query, view: "discover" } });
    const picker = await load({ kind: "initial", query: { ...query, view: "picker" } });
    assert.equal(discover.status, 200); assert.equal(picker.status, 200);
    if (discover.status === 200 && picker.status === 200) {
      assert.equal(discover.body.dataRevision, picker.body.dataRevision);
      assert.equal(discover.body.pages[0].rows.length, 1);
      assert.deepEqual(discover.body.pages[0].rows[0].valuation, picker.body.pages[0].rows[0].valuation);
    }
  } finally { provider.destroy(); }
});

test("native Newest uses same-block transaction and log positions, keeping provider dates in a mixed picker", async t => {
  const provider = new NativeProvider();
  t.after(() => provider.destroy());
  provider.launches = [
    { token: a("d"), vault: a("e"), transactionIndex: 4, index: 8 },
    { token, vault, transactionIndex: 1, index: 3 },
    { token: a("b"), vault: a("c"), transactionIndex: 4, index: 7 },
  ];
  const now = () => 150_000;
  const read = createNativeFusionReader(manifest, provider, { logger: silentLogger, now });
  const initial = await read(undefined, "registry");
  assert.equal(initial.kind, "ok");
  assert.equal(provider.headers, 5, "block evidence is checked once per range, not per launch");
  const candidate = (tokenAddress: string, time?: number) => {
    const result = decodeCandidate("clanker", { contract_address: tokenAddress, chain_id: 8453, factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4",
      name: "Other", symbol: "O", deployed_at: time === undefined ? undefined : new Date(time).toISOString() }, now());
    assert.equal(result.kind, "ok");
    return result.value;
  };
  const external = [candidate(a("8"), 90_000), candidate(a("6")), candidate(a("7"), 110_000), candidate(token, 130_000)];
  const scope = { chainId: 8453 as const, deploymentId: factory };
  const collection = createAssetCollection([{ ...scope, execution: initial.value.execution, fusion: signal => read(signal, "registry") }],
    async source => ok({ rows: source === "clanker" ? external : [], next: none(), fetchedAtMs: now() }), { logger: silentLogger, now });
  const load = createAssetLoadService(collection, now);
  const result = await load({ kind: "initial", query: { scope, view: "picker", filters: { sources: ["fusion", "clanker"], search: "" }, sort: "newest" } });
  assert.equal(result.status, 200);
  const rows = result.body.pages[0].rows;
  assert.deepEqual(rows.map(row => row.identity.address.toLowerCase()), [a("7"), a("d"), a("b"), token, a("8"), a("6")]);
  assert.deepEqual(rows[3].metadata.createdAtMs, some(100_000));
  assert.deepEqual(rows[3].provenance, ["fusion", "clanker"]);
  const full = await read();
  assert.equal(full.kind, "ok");
  assert.deepEqual(full.value.registrationPositions, initial.value.registrationPositions);
});

test("configured native and deposit factories keep distinct scopes with an embedded or sibling index", async t => {
  const indexDeployment = { schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337,
    settlementToken: quote, deploymentBlock: 26, contracts: { factory: a("a"), implementation: impl, executor } };
  const bankr = { ...manifest, venue: "bankr", contracts: { ...manifest.contracts, factory: a("b") } };
  const bundle = { schemaVersion: 2, defaultVenue: "clanker", deployments: { clanker: manifest } };
  const result = decodeReadDeployments({ ...bundle, indexDeployment }, basePin);
  assert.equal(result.kind, "ok");
  assert.deepEqual(result.value.map(row => [row.kind, row.manifest.contracts.factory]),
    [["native", factory], ["deposit", a("a")]]);
  const directory = await mkdtemp(path.join(tmpdir(), "fusion-deployments-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "deployment.json");
  const sidecar = path.join(directory, "index-deployment.json");
  await Promise.all([writeFile(file, JSON.stringify(bundle)), writeFile(sidecar, JSON.stringify(indexDeployment))]);
  assert.deepEqual(await loadReadDeployments({ FUSION_DEPLOYMENT_FILE: file, FUSION_INDEX_DEPLOYMENT_FILE: path.join(directory,"index-deployment.json") }, basePin), result);
  await writeFile(sidecar, "invalid JSON");
  assert.equal((await loadReadDeployments({ FUSION_DEPLOYMENT_FILE: file, FUSION_INDEX_DEPLOYMENT_FILE: path.join(directory,"index-deployment.json") }, basePin)).kind, "error");
  assert.equal(decodeReadDeployments({ ...bundle, indexDeployment: { ...indexDeployment, chainId: 8453 } }, basePin).kind, "error");
  assert.equal(decodeReadDeployments({ ...bundle, indexDeployment: { ...indexDeployment, contracts: manifest.contracts } }, basePin).kind, "error");
  assert.equal(decodeReadDeployments({ ...bundle, deployments: { clanker: bankr } }, basePin).kind, "error");
  assert.equal(decodeReadDeployments(indexDeployment, basePin).kind, "ok");
});

test("bundle default factory ordering stays explicit and an embedded index cannot hide a malformed sibling", async t => {
  const bankr = { ...manifest, venue: "bankr", contracts: { ...manifest.contracts, factory: a("b") } };
  const bundle = { schemaVersion: 2, defaultVenue: "clanker", deployments: { clanker: manifest } };
  assert.equal(decodeReadDeployments({ ...bundle, deployments: { bankr, clanker: manifest } }, basePin).kind, "error");
  const result = decodeReadDeployments(bundle, basePin);
  assert.equal(result.kind, "ok");
  assert.equal(result.value[0].manifest.contracts.factory, factory);
  const indexDeployment = { schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337,
    settlementToken: quote, deploymentBlock: 26, contracts: { factory: a("a"), implementation: impl, executor } };
  const directory = await mkdtemp(path.join(tmpdir(), "fusion-embedded-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "deployment.json");
  await writeFile(file, JSON.stringify({ ...bundle, indexDeployment }));
  await writeFile(path.join(directory, "index-deployment.json"), "unrelated malformed sibling");
  assert.deepEqual(await loadReadDeployments({ FUSION_DEPLOYMENT_FILE: file, FUSION_INDEX_DEPLOYMENT_FILE: path.join(directory,"index-deployment.json") }, basePin), { kind: "error", error: { code: "DEPLOYMENT_INVALID" } });
});
