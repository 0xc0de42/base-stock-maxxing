import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { basePin } from "../../helpers/backend-settings.mts";
import { decodeReadDeployments, loadReadDeployments, type NativeDeployment } from "../../../backend/src/assets/deployment.ts";
import { ZeroAddress } from "ethers";
import { projectNative } from "../../../backend/src/assets/native.ts";

const a = (digit: string): `0x${string}` => `0x${digit.repeat(40)}`;
const token = a("1"), factory = a("3"), impl = a("4"), adapter = a("5"), executor = a("6"), guard = a("7"), custody = a("8"), manager = a("9");
const hash = `0x${"ab".repeat(32)}`, quote = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const manifest: NativeDeployment = { venue: "clanker", chainId: 31337, settlementToken: quote, maxSupply: String(100n * 10n ** 18n), deploymentBlock: 25,
  contracts: { factory, implementation: impl, adapter, executor, guard, inventory: custody }, native: { poolManager: manager } };
test("native manifest accepts supported and legacy read scopes, rejects invalid deposit models", () => {
  assert.equal(decodeReadDeployments(manifest, basePin).kind, "ok");
  assert.equal(decodeReadDeployments({ ...manifest, venue: "bankr" }, basePin).kind, "error");
  assert.equal(decodeReadDeployments({ schemaVersion: 2, defaultVenue: "clanker", deployments: { clanker: manifest } }, basePin).kind, "ok");
  assert.equal(decodeReadDeployments({ ...manifest, issuanceModel: "native" }, basePin).kind, "error");
  assert.equal(decodeReadDeployments({ ...manifest, contracts: { ...manifest.contracts, factory: ZeroAddress } }, basePin).kind, "error");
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
