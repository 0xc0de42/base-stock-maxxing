import { testDouble } from "../../helpers/test-double.cts";
import { deploymentFixture, marketFixture } from "../../helpers/fixtures.cts";
import type { LiveBackend } from "../../../frontend/src/fusion/live/backend.ts";
import type {
  DeploymentManifest,
  Address,
  Venue,
  BlockRef,
} from "../../../frontend/src/fusion/live/types.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { validateConfiguration } from "../../../frontend/src/fusion/live/server/config.ts";
import { originalHost } from "../../../frontend/src/fusion/live/originalHost.ts";
import { executionEnabled } from "../../../frontend/src/fusion/live/deployment.ts";
const a = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const quote = {
  address: a(100),
  symbol: "USDC",
  name: "USD Coin",
  decimals: 6,
};
const make = (venue: Venue, offset = 0): DeploymentManifest => ({
  schemaVersion: 1,
  venue,
  chainId: 31337,
  settlementToken: quote.address,
  maxSupply: "1000000000000000000000000000",
  deploymentBlock: 1,
  native: {},
  ...(venue === "bankr" && { launchpadId: "1" }),
  contracts: Object.fromEntries(
    [
      "factory",
      "implementation",
      "adapter",
      "executor",
      "guard",
      "inventory",
    ].map((k, i) => [k, a(1 + offset + i)]),
  ) as DeploymentManifest["contracts"],
});
const clanker = make("clanker"),
  bankr = make("bankr", 10);
const bundle = {
  schemaVersion: 2 as const,
  defaultVenue: "clanker" as const,
  deployments: { clanker, bankr },
};

test("two native systems load through one validated config while legacy manifests still work", () => {
  const result = validateConfiguration(bundle);
  assert.deepEqual(Object.keys(result.deployments), ["clanker", "bankr"]);
  assert.equal(
    result.deployments.bankr!.contracts.factory.toLowerCase(),
    bankr.contracts.factory,
  );
  assert.equal(validateConfiguration(clanker).defaultVenue, "clanker");
  assert.equal(result.deployments.clanker!.executionEnabled, true);
});

test("combined configuration rejects mixed chains, quotes, identities and missing Bankr pad", () => {
  for (const patch of [
    { chainId: 8453 },
    { settlementToken: a(900) },
    { contracts: clanker.contracts },
    { launchpadId: undefined },
  ]) {
    assert.throws(() =>
      validateConfiguration({
        ...bundle,
        deployments: { clanker, bankr: { ...bankr, ...patch } },
      }),
    );
  }
  assert.throws(() =>
    validateConfiguration({ ...bundle, deployments: { clanker: bankr } }),
  );
});

test("Base execution requires explicit readiness while imported read-only deployments remain usable", () => {
  assert.equal(executionEnabled({ ...clanker, chainId: 8453 }), false);
  assert.equal(
    executionEnabled({ ...clanker, chainId: 8453, executionEnabled: true }),
    true,
  );
  assert.equal(
    executionEnabled({ ...clanker, executionEnabled: false }),
    false,
  );
});

const block = { number: 77, hash: "0x" + "ab".repeat(32), timestamp: 1000 };
function fake(manifest: DeploymentManifest, token: Address, failure = false) {
  return testDouble<LiveBackend>({
    manifest,
    provider: { getBlock: async () => block },
    async load(
      account: Address | undefined,
      signal: AbortSignal | undefined,
      at: BlockRef,
    ) {
      assert.deepEqual(at, block, "both registries use one pinned block");
      if (failure) throw new Error("temporarily unavailable");
      return {
        venue: manifest.venue,
        chainId: manifest.chainId,
        factory: manifest.contracts.factory,
        block,
        quote,
        account,
        warnings: [],
        registeredTokens: [token],
        markets: [
          marketFixture({
            venue: manifest.venue,
            factory: manifest.contracts.factory,
            token: {
              address: token,
              name: "Fixture",
              symbol: "TEST",
              decimals: 18,
            },
            vault: a(Number(BigInt(token)) + 1000),
          }),
        ],
      };
    },
  });
}

test("discovery unions registries while retaining each factory snapshot for action routing", async () => {
  const c = fake(clanker, a(201)),
    b = fake(bankr, a(202));
  const snapshot = await originalHost(c, "wallet-scope", [c, b]).load();
  assert.equal(snapshot.live!.markets.length, 2);
  assert.equal(snapshot.live!.factory, clanker.contracts.factory);
  assert.equal(
    snapshot.live!.deployments!.bankr!.factory,
    bankr.contracts.factory,
  );
  assert.equal(snapshot.scope, "wallet-scope");
  const switched = await originalHost(b, "wallet-scope", [c, b]).load();
  assert.equal(switched.live!.factory, bankr.contracts.factory);
  assert.deepEqual(
    switched.live!.markets.map((m) => m.token.address),
    snapshot.live!.markets.map((m) => m.token.address),
  );
});

test("one failed registry does not hide verified portfolios from the other", async () => {
  const c = fake(clanker, a(201), true),
    b = fake(bankr, a(202));
  const snapshot = await originalHost(c, "scope", [c, b]).load();
  assert.equal(snapshot.live!.markets.length, 1);
  assert.equal(snapshot.live!.deployments!.clanker, undefined);
  assert.equal(snapshot.live!.warnings[0].code, "DEPLOYMENT_READ_FAILED");
});
