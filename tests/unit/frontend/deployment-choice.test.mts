import test from "node:test";
import { testDouble } from "../../helpers/test-double.cts";
import type { IndexClient } from "../../../frontend/src/fusion/index/client.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { Interface } from "ethers";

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
const { needsFeeReview, parseIndexDeployment, indexClientForFactory, indexDeploymentHost } = mod.exports;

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

/** A client on its own chain state: `registered` is what its factory answers, and an unreachable one can't be read. */
function registry(manifest: ReturnType<typeof parseIndexDeployment>, registered: boolean, reachable = true) {
  const reads = { count: 0 };
  const factory = new Interface(["function isVault(address) view returns(bool)"]);
  const client = testDouble<IndexClient>({
    manifest,
    block: async () => {
      reads.count++;
      if (!reachable) throw new Error("RPC unavailable");
      return { number: 9, hash: "0x9", timestamp: 1 };
    },
    validate: async () => {},
    unchanged: async () => {},
    token: async () => ({ address: address("8"), name: "USD Coin", symbol: "USDC", decimals: 6 }),
    market: async () => ({ address: address("d"), name: "Mix", symbol: "MIX", metadataURI: "", creator: address("e"), supply: 1n,
      userShares: 0n, holdings: [], backingUsdc: 1n, closed: false, block: { number: 9, hash: "0x9", timestamp: 1 } }),
    provider: { call: async () => factory.encodeFunctionResult("isVault", [registered]) },
  });
  return { client, reads };
}

test("a portfolio is looked up in an older registry only when no newer one registered it", async () => {
  assert(both.executionVersion === 5);
  const [oldest] = both.previousVaultDeployments ?? [];
  const previous = both.previousIndexDeployment;
  assert(oldest && previous);
  const identity = { chainId: 8453, address: address("d") };
  const open = async (primary: boolean, primaryReachable = true) => {
    const clients = [registry(both, primary, primaryReachable), registry(previous, false), registry(oldest, true)] as const;
    const host = indexDeploymentHost(clients[0].client, "test", clients[1].client, undefined, clients[2].client);
    const result = await host.loadTokenSnapshot(identity);
    return { result, reads: clients.map((entry) => entry.reads.count) };
  };
  const newest = await open(true);
  assert(newest.result.kind === "ok");
  assert.equal(newest.result.value.live?.factory, both.contracts.factory);
  assert.deepEqual(newest.reads, [1, 0, 0]);

  const older = await open(false);
  assert(older.result.kind === "ok");
  assert.equal(older.result.value.live?.factory, oldest.contracts.factory);
  assert.deepEqual(older.reads, [1, 1, 1]);

  const failed = await open(true, false);
  assert(failed.result.kind === "error");
  assert.equal(failed.result.error.code, "READ_FAILED");
  assert.deepEqual(failed.reads, [1, 0, 0], "A read failure is not an answer about registration");
});
