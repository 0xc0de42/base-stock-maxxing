import test from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, Interface, id, keccak256, type JsonRpcProvider, type JsonRpcSigner } from "ethers";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareFork } from "../../../scripts/demo/fork-lifecycle.cts";
import { testDouble } from "../../helpers/test-double.cts";
import { seedOriginals } from "../../../scripts/demo/seed/originals";
import type { SeedClient } from "../../../scripts/demo/seed-client";
import { verifyBigTech } from "../../../scripts/demo/seed/stocks";
import { originalStocks } from "../../../scripts/demo/original-stocks";
import { reviewShowcase, verifyPreviousPopulation } from "../../../scripts/demo/showcase-journal";
import { asAddress, hashValue } from "../../../frontend/src/fusion/live/units";
import { vaultFeeInput, VAULT_FEE_DEFAULTS, VAULT_FIRST_PURCHASE } from "../../../frontend/src/fusion/index/vaultFees";
import { parseIndexDeployment } from "../../../packages/fusion-read/src/indexDeployment";
import previous from "./fixtures/showcase-v2.json";
import launches from "./fixtures/launch-records.json";
import { showcase, indexedSlot } from "../../../scripts/demo/showcase";
import { verifyWeights } from "../../../scripts/demo/launch-evidence";
import { ROUTE_TUPLE } from "../../../packages/fusion-read/src/indexAbi";
import stocks from "../../../backend/src/catalog/cstockPools.json";
import type { Address } from "../../../frontend/src/fusion/live/types";

const first = "0x0000000000000000000000000000000000000011";
const second = "0x0000000000000000000000000000000000000022";
const children = new Map<string, Address>([["D0001", first], ["D0002", second]]);

test("showcase keeps 96 distinct symbols and reserves only three stock slots", () => {
  const slots = Array.from({ length: 96 }, (_, i) => indexedSlot(i, 96, children));
  assert.equal(new Set(slots.map(s => s.form.symbol)).size, 96);
  assert.deepEqual(slots.slice(0, 3).map(s => s.form.name),
    ["Chipmakers", "Big Tech", "Tech Basket of Baskets"]);
  assert.equal(showcase.version, "indexed-showcase-v3");
  assert.deepEqual(slots[1].form.picks, ["AAPLc", "MSFTc"].map((symbol, index) => ({
    asset: originalStocks.find(stock => stock.symbol === symbol)?.address, weight: index ? "30" : "70",
  })));
  const allowed = new Set([...originalStocks.map(row => row.address), ...children.values()]);
  assert(slots.every(slot => slot.form.picks.every(pick => allowed.has(pick.asset))));
  for (const [i, slot] of slots.entries()) {
    const previous = indexedSlot(i, 96);
    assert.equal(slot.form.symbol, previous.form.symbol);
    if (i >= 3) assert.deepEqual(slot, previous);
  }
});

test("parent requires both confirmed children even when resuming after a partial launch", () => {
  assert.throws(() => indexedSlot(2, 96, new Map([["D0001", first]])), /missing confirmed D0002/);
  assert.deepEqual(indexedSlot(2, 96, children).form.picks, [
    { asset: first, weight: "50" }, { asset: second, weight: "50" },
  ]);
});

test("receipt weights use value, reject swapped assets, changed amounts and drift", () => {
  const slot = indexedSlot(2, 96, children);
  const legs = [
    { asset: first, amount: "25", ratio: { numerator: "1", denominator: "2" } },
    { asset: second, amount: "50", ratio: { numerator: "1", denominator: "1" } },
  ];
  assert.deepEqual(verifyWeights(slot, legs, [25n, 50n]), [first, second]);
  assert.throws(() => verifyWeights(slot, [...legs].reverse(), [50n, 25n]));
  assert.throws(() => verifyWeights(slot, legs, [26n, 50n]), /changed quantity/);
  legs[0].ratio.denominator = "1";
  assert.throws(() => verifyWeights(slot, legs, [25n, 50n]), /initial weights/);
});

test("verified direct AX1 route matches the recorded executor digest", () => {
  const { ax1 } = previous;
  const route = [0, [[ax1.token, stocks.usdc, 0, 200, ax1.hook]], [], []];
  assert.equal(keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [route])), ax1.digest);
});

const manifest = parseIndexDeployment({
  schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5,
  routePolicyVersion: 1, settlementToken: stocks.usdc, preview: first, deploymentBlock: 10,
  contracts: { factory: first, executor: second, implementation: first },
});
test("a vanished child receipt blocks an interrupted seed before any approval or parent submission", async () => {
  const hash = id("child creation");
  const reads: string[] = [];
  const provider = testDouble<JsonRpcProvider>({
    getTransactionReceipt: async (requested: string) => { reads.push(requested); return null; },
  });
  await assert.rejects(seedOriginals({
    instance: id("seed"), client: testDouble<SeedClient>({ manifest, provider }), app: provider,
    creator: testDouble<JsonRpcSigner>({ address: first }), trader: testDouble<JsonRpcSigner>({ address: second }),
    width: 1, count: 3, naming: { kind: "fresh" }, images: [], signal: new AbortController().signal,
    read: name => name === "D0002.json" ? { symbol: "D0002", vault: second, creation: hash } : undefined,
    save: () => assert.fail("Unexpected write"),
  }), /Missing confirmed child D0002/);
  assert.deepEqual(reads, [hash]);
});

const context = { manifest, history: 3, creatorAddress: first, traderAddress: second };
function journal(scenario: unknown) {
  const fees = vaultFeeInput(VAULT_FEE_DEFAULTS);
  assert(fees.kind === "ok");
  const run = { scenario, fees: fees.value, purchase: VAULT_FIRST_PURCHASE, manifest, creatorAddress: first, traderAddress: second };
  return { ...run, block: 12, hash: id("block"), identity: hashValue({ ...run, history: 3, stocks: originalStocks }) };
}

test("current and restored runs bind the exact scenario, accounts, fees, artwork and deployment", () => {
  for (const scenario of [showcase, previous]) {
    const saved = journal(scenario);
    const reviewed = reviewShowcase(scenario.version, saved, context);
    assert(reviewed.kind === "ok");
    assert.equal(reviewed.value.kind, scenario === previous ? "historical" : "current");
    for (const patch of [{ creatorAddress: second }, { traderAddress: first }, { manifest: {} }, { purchase: {} }, { fees: {} }])
      assert.equal(reviewShowcase(scenario.version, { ...saved, ...patch }, context).kind, "error");
    assert.equal(reviewShowcase(scenario.version, saved, { ...context, imageCatalog: id("changed") }).kind, "error");
    assert.equal(reviewShowcase(scenario.version, journal({ ...scenario, baskets: [] }), context).kind, "error");
  }
  assert.equal(reviewShowcase(showcase.version, journal(previous), context).kind, "error");
  assert.equal(reviewShowcase(previous.version, journal(showcase), context).kind, "error");
});

test("v2 verifies original weights and confirmed children read-only and refuses partial or replaced history", async () => {
  const reviewed = reviewShowcase(previous.version, journal(previous), context);
  assert(reviewed.kind === "ok" && reviewed.value.kind === "historical");
  const historical = reviewed.value;
  const records = launches.map(row => ({ ...row, complete: true, block: row.launchExposure.block.number,
    blockHash: row.launchExposure.block.hash, creation: id(row.symbol), deposit: id("deposit" + row.symbol) }));
  const visited: string[] = [];
  const inspect = (rows: typeof records, canonical = true) => verifyPreviousPopulation(historical, 3, 0,
    name => rows.find(row => row.symbol + ".json" === name),
    async (number, hash) => canonical && records.some(record => record.block === number && record.blockHash === hash),
    async slot => {
      const row = records.find(item => item.symbol === slot.form.symbol);
      assert(row);
      if (row.symbol === "D0002") assert.equal(slot.form.name, "Base and Big Tech");
      verifyWeights(slot, row.review.legs, row.review.legs.map(leg => BigInt(leg.amount)));
      visited.push(row.symbol);
      return asAddress(row.vault);
    });
  const before = JSON.stringify(records);
  assert.equal((await inspect(records)).kind, "ok");
  assert.deepEqual(visited, ["D0001", "D0002", "D0003"]);
  assert.deepEqual(await inspect(records.slice(0, 1)), { kind: "error", error: "SHOWCASE_INCOMPLETE" });
  assert.deepEqual(await inspect(records, false), { kind: "error", error: "SHOWCASE_MISMATCH" });
  assert.equal(JSON.stringify(records), before);
});

test("a sealed v2 checkpoint restores only against its own preset fingerprint without changing its evidence", t => {
  const root = mkdtempSync(join(tmpdir(), "fusion-showcase-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pin = { chainId: 8453 as const, blockNumber: 123, blockHash: id("pin") };
  const current = "b".repeat(64), old = "a".repeat(64);
  assert.equal(prepareFork(root, { kind: "fresh", pin }, old).kind, "ok");
  mkdirSync(join(root, "chain"));
  for (const file of ["chain/state.json", "chain/mnemonic", "funding.json", "indexed.json"])
    writeFileSync(join(root, file), "fixture");
  const checkpoint = JSON.stringify({ scenario: previous.version });
  writeFileSync(join(root, "bootstrap.json"), checkpoint);
  assert.equal(prepareFork(root, { kind: "snapshot" }, current + "." + old).kind, "ok");
  const [saved] = readdirSync(join(root, "checkpoints"));
  const restore = { kind: "restore" as const, id: saved };
  assert.deepEqual(prepareFork(root, restore, old + "." + current), { kind: "error", error: "PRESET_MISMATCH" });
  assert.equal(prepareFork(root, restore, current + "." + old).kind, "ok");
  assert.equal(readFileSync(join(root, "bootstrap.json"), "utf8"), checkpoint);
  assert.equal(readFileSync(join(root, "preset-v1.sha256"), "utf8"), old);
});

test("Big Tech preflight at an empty launch window only reads the two stock markets at the pin", async () => {
  const pin = { settlementToken: stocks.usdc, blockNumber: 42, blockHash: id("pin") };
  const abi = new Interface(["function symbol() returns(string)", "function token0() returns(address)",
    "function token1() returns(address)", "function liquidity() returns(uint128)"]);
  const reads = new Set<string>();
  for (const ready of [true, false]) {
    let illiquid = "", replaced = false, registrations = 0;
    const provider = testDouble<JsonRpcProvider>({
      getBlock: async (number: number) => {
        assert.equal(number, pin.blockNumber);
        return { hash: replaced ? id("replacement") : pin.blockHash };
      },
      getSigner: async () => { registrations++; assert(ready); },
      call: async ({ to, data, blockTag }: { to: string; data: string; blockTag: number }) => {
        assert.equal(blockTag, pin.blockNumber);
        const stock = originalStocks.find(row => row.address === to || row.pool === to);
        assert(stock);
        reads.add(stock.symbol);
        const method = abi.parseTransaction({ data })?.name;
        assert(method);
        const results: Record<string, unknown> = {
          symbol: stock.symbol, token0: pin.settlementToken, token1: stock.address,
          liquidity: stock.symbol === illiquid ? 0n : 1n,
        };
        return abi.encodeFunctionResult(method, [results[method]]);
      },
    });
    assert.equal((await verifyBigTech(provider, pin)).kind, "ok");
    for (illiquid of ["AAPLc", "MSFTc"])
      assert.deepEqual(await verifyBigTech(provider, pin), { kind: "error", error: "SHOWCASE_STOCK_UNAVAILABLE" });
    illiquid = "";
    replaced = true;
    assert.deepEqual(await verifyBigTech(provider, pin), { kind: "error", error: "SHOWCASE_PIN_CHANGED" });
    assert.equal(registrations, 0);
  }
  assert.deepEqual([...reads], ["AAPLc", "MSFTc"]);
});
