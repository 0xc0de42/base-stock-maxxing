import test from "node:test";
import { testDouble } from "../../helpers/test-double.cts";
import type { IndexClient } from "../../../frontend/src/fusion/index/client.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";

const compiled = buildSync({
  stdin: {
    contents: 'export * from "./src/fusion/index/deployments"; export { parseIndexDeployment } from "./src/fusion/index/types"; export { needsFeeReview } from "./src/fusion/index/vaultFees";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
type Module = typeof import("../../../frontend/src/fusion/index/deployments.ts")
  & Pick<typeof import("../../../frontend/src/fusion/index/types.ts"), "parseIndexDeployment">
  & Pick<typeof import("../../../frontend/src/fusion/index/vaultFees.ts"), "needsFeeReview">;
const mod = { exports: {} as Module };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
const { needsFeeReview, parseIndexDeployment, indexClientForFactory } = mod.exports;

const address = (digit: string) => "0x" + digit.repeat(40);
const base = (factory: string) => ({ schemaVersion: 1, chainId: 31337, settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", deploymentBlock: 1,
  contracts: { factory: address(factory), implementation: address("8"), executor: address("9") } });
const deposit = { ...base("2"), issuanceModel: "deposit", executionVersion: 2 };
const feeVault = { ...base("5"), issuanceModel: "clanker-vault", executionVersion: 5 };
const priorVault = { ...feeVault, ...base("6") };
const both = parseIndexDeployment({ ...feeVault, previousIndexDeployment: deposit, previousVaultDeployment: priorVault });

test("both local registries remain addressable while new launches stay on the primary factory", () => {
  assert.equal(both.executionVersion, 5);
  const history = parseIndexDeployment({ ...both, previousVaultDeployments: [priorVault, { ...priorVault, ...base("7") }] });
  assert.equal(history.executionVersion, 5);
  assert.equal(history.previousVaultDeployments?.length, 2);
  assert.equal(needsFeeReview({ manifest: history }, address("7")), true);
  assert.throws(() => parseIndexDeployment({ ...both, previousVaultDeployments: [priorVault, priorVault] }));
  const primary = testDouble<IndexClient>({ manifest: both });
  const earlier = testDouble<IndexClient>({ manifest: both.previousIndexDeployment });
  const prior = testDouble<IndexClient>({ manifest: both.previousVaultDeployments?.[0] });
  assert.equal(indexClientForFactory(address("6"), primary, earlier, prior), prior);
  assert.equal(indexClientForFactory(address("5"), primary, earlier), primary);
  assert.equal(indexClientForFactory(address("2"), primary, earlier), earlier);
  assert.equal(indexClientForFactory(address("2"), primary), undefined);
  assert.equal(indexClientForFactory(address("3"), primary, earlier), undefined);
  assert.equal(indexClientForFactory(undefined, primary, earlier), undefined);
});

test("the earlier registry must be a separate same-chain deposit deployment", () => {
  for (const invalid of [deposit, feeVault, { ...priorVault, ...base("2") }, { ...priorVault, previousIndexDeployment: deposit }]) {
    assert.throws(() => parseIndexDeployment({ ...feeVault, previousIndexDeployment: deposit, previousVaultDeployment: invalid }));
    assert.throws(() => parseIndexDeployment({ ...both, previousVaultDeployments: [invalid] }));
  }
  for (const invalid of [{ ...deposit, chainId: 8453 }, { ...deposit, contracts: feeVault.contracts }, feeVault]) {
    assert.throws(() => parseIndexDeployment({ ...feeVault, previousIndexDeployment: invalid }));
  }
});

test("a single registry keeps its own detail client", () => {
  for (const manifest of [deposit, feeVault]) {
    const only = testDouble<IndexClient>({ manifest: parseIndexDeployment(manifest) });
    assert.equal(indexClientForFactory(manifest.contracts.factory, only), only);
  }
});

test("only portfolios owned by a fee vault factory need a fee review before buying", () => {
  assert.equal(needsFeeReview({ manifest: both }, address("5")), true);
  assert.equal(needsFeeReview({ manifest: both }, address("6")), true);
  assert.equal(needsFeeReview({ manifest: both }, address("2")), false);
  assert.equal(needsFeeReview({ manifest: both }, undefined), false);
  assert.equal(needsFeeReview({ manifest: parseIndexDeployment(deposit) }, address("2")), false);
  assert.equal(needsFeeReview(undefined, undefined), false);
});
