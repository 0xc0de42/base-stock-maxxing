import test from "node:test";
import assert from "node:assert/strict";
import { none, err, some, assetRowSchema, type CatalogRow } from "@fusion/catalog-contracts";
import { normalizeCatalog, decimal, mergeAssets } from "../../../backend/src/assets/normalize.ts";
import { projectFusion, sumBacking } from "../../../backend/src/assets/fusion.ts";
import { decodeDepositDeployment } from "../../../backend/src/assets/deployment.ts";
import { VaultWiringError, verifyVaultWiring } from "../../../packages/fusion-read/src/vaultWiring.ts";
import { basePin } from "../../helpers/backend-settings.mts";
import { vaultFixture } from "./fixtures/vault.mts";
import { toBeHex, ZeroAddress } from "ethers";
import { parseIndexDeployment } from "../../../packages/fusion-read/src/indexDeployment.ts";
import { launchRow } from "./fixtures/observations.mts";

const address = "0x1111111111111111111111111111111111111111";
const block = { number: 25, hash: `0x${"ab".repeat(32)}`, timestamp: 100 };
const scope = { chainId: 8453 as const, deploymentId: "fixture" };
const execution = { kind: "source-chain" as const };
const fusion = (values: Array<bigint | undefined>, supply = 10n ** 18n) => projectFusion({ address, name: "Basket", symbol: "B", creator: address, supply, backing: sumBacking(values), block, fetchedAtMs: 100_000, execution, deploymentId: scope.deploymentId });

const factoryAddress = "0x2222222222222222222222222222222222222222", executorAddress = "0x3333333333333333333333333333333333333333";
const settlement = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const manifest = { schemaVersion: 1 as const, issuanceModel: "deposit" as const, executionVersion: 2 as const, chainId: 31337 as const, settlementToken: settlement, deploymentBlock: 25, contracts: { factory: factoryAddress, implementation: address, executor: executorAddress } } as const;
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
  const priced = normalizeCatalog(launchRow(address, 100_000), scope.deploymentId, execution);
  assert.equal(priced.volume24h.status, "available");
  if (priced.volume24h.status === "available") assert.equal(priced.volume24h.value.amount, "0");
  const unpriced = normalizeCatalog(launchRow(address, 100_000, null), scope.deploymentId, execution);
  assert.equal(unpriced.valuation.primary.status, "unavailable"); assert.equal(unpriced.volume24h.status, "unavailable");
  assert.equal(decimal(1e-18), "0.000000000000000001"); assert.equal(decimal(1e21), "1000000000000000000000");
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
  const other = normalizeCatalog(launchRow(address, 100_000), scope.deploymentId, execution);
  if (other.valuation.primary.status === "available") other.valuation.primary.context.fetchedAtMs = 100_000_000;
  const [merged] = mergeAssets([other, stock]);
  assert.deepEqual(merged, { ...stock, provenance: ["stocks", "clanker"] });
  assert(assetRowSchema.safeParse(merged).success);
  const withoutSupply = normalizeCatalog({ ...candidate, supply: { status: "unavailable", reason: "provider-failed" } }, scope.deploymentId, execution);
  assert.deepEqual(withoutSupply.supplyValue, { status: "unavailable", reason: "incomplete-valuation" });
});
test("registry identity keeps NAV and USD alternative from duplicate provider", () => {
  const [row] = mergeAssets([normalizeCatalog(launchRow(address, 100_000), scope.deploymentId, execution), fusion([10_000_000n])]);
  assert.deepEqual(row.provenance, ["fusion", "clanker"]); assert.equal(row.classification, "fusion-portfolio");
  if (row.valuation.primary.status === "available") assert.equal(row.valuation.primary.value.currency, "USDC");
  assert.equal(row.valuation.alternatives.length, 1);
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
test("duplicate metric selection preserves complete coverage over a newer partial observation", () => {
  const complete = normalizeCatalog(launchRow(address, 100_000), scope.deploymentId, execution);
  const partial = structuredClone(complete);
  if (complete.volume24h.status !== "available" || partial.volume24h.status !== "available") throw new Error("fixture");
  complete.volume24h.value.interval.coverage = "complete";
  partial.volume24h.value.interval.coverage = "partial";
  partial.volume24h.context.fetchedAtMs += 1000;
  partial.volume24h.value.amount = "123";
  assert.deepEqual(mergeAssets([complete, partial])[0].volume24h, complete.volume24h);
});

test("unpriced collateral has no backing observation, while observed zero remains available", () => {
  const missing = fusion([undefined]).extension;
  const zero = fusion([0n]).extension;
  assert.equal(missing.kind === "fusion" && missing.backing.status, "unavailable");
  assert.equal(zero.kind === "fusion" && zero.backing.status, "available");
});

test("the vault checks the compiled preview, policy, factory, launch cap and both funded caps at one block", async () => {
  const { provider, state, manifest, head } = vaultFixture();
  const valid = { ...state };
  await verifyVaultWiring(provider, manifest, head);
  state.policy = 2n;
  await verifyVaultWiring(provider, { ...manifest, routePolicyVersion: 2 }, head);
  Object.assign(state, valid);
  for (const patch of [
    { code: "0x" }, { code: state.code + "00" }, { factoryVersion: 4n }, { launchCap: 5_000_001n },
    { implementation: address }, { executor: address }, { policy: 2n }, { verifier: ZeroAddress },
    { previewFactory: address }, { funder: ZeroAddress }, { chainId: 8453n },
    { allowance: 9_999_999n }, { allowance: 10_000_001n }, { balance: 9_999_999n },
  ]) {
    Object.assign(state, valid, patch);
    await assert.rejects(verifyVaultWiring(provider, manifest, head), VaultWiringError);
  }
  Object.assign(state, valid);
  await assert.rejects(verifyVaultWiring(provider, manifest, manifest.deploymentBlock - 1), VaultWiringError);
});

test("V5 still accepts the preview deployed with 14 stocks, which differs only in its embedded source hashes", async () => {
  const { provider, state, manifest, head } = vaultFixture();
  const hashes = /(?<=a2646970667358221220)[0-9a-f]{64}/g;
  const earlier = [
    "c4eb364614e1e0a88e79b74b7b70f720c540a3edba14cc63028c281e26934118",
    "38d491c5c55e7faa912ce4f57706a41ad38e0cf0521e9d65bc337c69c56d1917",
  ];
  const current = state.code;
  assert.equal(current.match(hashes)?.length, earlier.length);
  state.code = current.replace(hashes, () => earlier.shift() ?? "");
  assert.notEqual(state.code, current);
  await verifyVaultWiring(provider, manifest, head);
  state.code = current.replace(hashes, "0".repeat(64));
  await assert.rejects(verifyVaultWiring(provider, manifest, head), VaultWiringError);
});

test("a vault deployment names its preview exactly when it uses the indexed route policy", () => {
  const { manifest } = vaultFixture();
  assert.throws(() => parseIndexDeployment({ ...manifest, preview: undefined }), /Missing deployment address/);
  assert.throws(() => parseIndexDeployment({ ...manifest, routePolicyVersion: undefined }), /requires the local indexed vault factory/);
});
