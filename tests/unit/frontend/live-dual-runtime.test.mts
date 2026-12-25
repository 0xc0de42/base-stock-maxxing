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
import { validateConfiguration } from "../../../frontend/src/fusion/live/deploymentConfiguration.ts";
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
const clanker = make("clanker");
const bundle = {
  schemaVersion: 2 as const,
  defaultVenue: "clanker" as const,
  deployments: { clanker },
};

test("Clanker bundles and standalone native manifests share the same validated config", () => {
  const result = validateConfiguration(bundle);
  assert.deepEqual(Object.keys(result.deployments), ["clanker"]);
  assert.equal(
    result.deployments.clanker?.contracts.factory.toLowerCase(),
    clanker.contracts.factory,
  );
  assert.equal(validateConfiguration(clanker).defaultVenue, "clanker");
  assert.equal(result.deployments.clanker!.executionEnabled, true);
});

test("unknown native venues cannot enter a deployment bundle", () => {
  const retired = { ...clanker, venue: "bankr" };
  assert.throws(() => validateConfiguration(testDouble<DeploymentManifest>(retired)));
  assert.throws(() => validateConfiguration({ ...bundle, deployments: { ...bundle.deployments, ...{ bankr: retired } } }));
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
      assert.equal(at, undefined);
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

test("native discovery retains the originating factory and account scope for actions", async () => {
  const snapshot = await originalHost(fake(clanker, a(201)), "wallet-scope").load();
  assert.equal(snapshot.live?.markets.length, 1);
  assert.equal(snapshot.live?.factory, clanker.contracts.factory);
  assert.equal(snapshot.live?.markets[0].factory, clanker.contracts.factory);
  assert.equal(snapshot.scope, "wallet-scope");
});

test("a failed native registry cannot produce an empty successful snapshot", async () => {
  await assert.rejects(originalHost(fake(clanker, a(201), true), "scope").load(), /temporarily unavailable/);
});
