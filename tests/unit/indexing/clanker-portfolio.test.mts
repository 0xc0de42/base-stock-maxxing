import assert from "node:assert/strict";
import { test } from "node:test";
import { none, some, type AssetLoadResponseV2 } from "@fusion/catalog-contracts";
import { id, toBeHex } from "ethers";
import { normalizeCatalog } from "../../../backend/src/assets/normalize.js";
import { registerVaultRoute } from "../../../frontend/src/fusion/index/routeCheck.js";
import { originalStocks } from "../../../scripts/demo/original-stocks.js";
import { catalogToken } from "../../helpers/catalog-snapshot.mjs";
import {
  pageFetch,
  portfolioFixture,
  portfolioLookup,
  portfolioPicks,
  selectPortfolio,
} from "../../helpers/clanker-portfolio.mjs";
import launches from "../catalog/fixtures/clanker-logs.json" with { type: "json" };

// Reuse the checked-in launch bytes and demo stocks. No fork, signer or HTTP listener.
const { token: recordedToken, log } = launches[0];
const timestamp = Number(log.blockTimestamp);
const fixture = portfolioFixture.parse({
  pin: { chainId: 8453, blockNumber: Number(log.blockNumber), blockHash: log.blockHash },
  factory: toBeHex(10, 20),
  deploymentHash: id("deployment"),
  launch: { token: recordedToken, factory: log.address, txHash: log.transactionHash },
  stocks: originalStocks.filter((stock) => ["MSFTc", "AAPLc"].includes(stock.symbol)).map((stock) => stock.address),
});
const { token } = fixture.launch;
type Lookup = Extract<AssetLoadResponseV2, { kind: "lookup" }>;
function lookup(): Lookup {
  const { pin, factory, deploymentHash, stocks } = fixture;
  const execution = {
    kind: "fork",
    chainId: 31337,
    sourceChainId: 8453,
    instanceId: factory + ":" + deploymentHash,
    forkBlock: { number: String(pin.blockNumber), hash: pin.blockHash },
  } as const;
  function row(address: string, source: "clanker" | "stocks") {
    const asset = catalogToken({ token: address, name: source, symbol: source }, source);
    if (source === "clanker") asset.launchedAtMs = some(timestamp * 1000);
    return normalizeCatalog(asset, factory, execution);
  }
  return {
    version: 2,
    kind: "lookup",
    scope: { chainId: 8453, deploymentId: factory },
    epoch: "a",
    sequence: 1,
    execution,
    sources: (["stocks", "clanker"] as const).map((source) => ({
      source,
      status: "healthy",
      enumeration: "complete",
      reason: none(),
      refresh: "idle",
      fetchedAtMs: some(1),
    })),
    launchHints: [fixture.launch],
    rows: [row(stocks[1], "stocks"), row(token, "clanker"), row(stocks[0], "stocks")],
  };
}

test("only the bound launch and two distinct stocks in fixture order are accepted", () => {
  const [a, b] = fixture.stocks;
  for (const stocks of [[a], [a, a], [token, b], [a, b, token]])
    assert.equal(portfolioFixture.safeParse({ ...fixture, stocks }).success, false);
  const request = portfolioLookup(fixture);
  assert.deepEqual(request.addresses, [token, a, b]);
  assert.equal(request.kind, "lookup");
  const picks = portfolioPicks(fixture, timestamp, lookup());
  assert.deepEqual(
    picks.map((pick) => pick.address.toLowerCase()),
    request.addresses,
  );
  for (const update of [
    { deploymentHash: id("other") },
    { pin: { ...fixture.pin, blockHash: id("replaced") } },
    { factory: toBeHex(12, 20) },
    { launch: { ...fixture.launch, txHash: id("different launch") } },
  ])
    assert.throws(() => portfolioPicks({ ...fixture, ...update }, timestamp, lookup()));
  assert.throws(
    () => portfolioPicks(fixture, timestamp, { ...lookup(), rows: lookup().rows.slice(1) }),
    /Missing fixture asset/,
  );
  assert.throws(() => portfolioPicks(fixture, timestamp, { ...lookup(), launchHints: [] }), /launch transaction/);
});

test("window excludes the cutoff and post-pin launches, with no fallback for missing timestamps", () => {
  assert.throws(() => portfolioPicks(fixture, timestamp + 3600, lookup()), /final hour/);
  assert.throws(() => portfolioPicks(fixture, timestamp - 1, lookup()), /final hour/);
  const response = lookup();
  response.rows[1].metadata.createdAtMs = none();
  assert.throws(() => portfolioPicks(fixture, timestamp, response), /final hour/);
});

test("mixed provenance, disabled stocks and a registered launch cannot be selected", () => {
  const response = lookup();
  response.rows[1].provenance.push("stocks");
  assert.throws(() => portfolioPicks(fixture, timestamp, response));
  const disabled = lookup();
  disabled.rows[0].capabilities = { status: "unavailable", deploymentId: fixture.factory, reason: "route-unavailable" };
  assert.throws(() => portfolioPicks(fixture, timestamp, disabled), /Disabled asset/);
  const registered = lookup();
  registered.rows[1].capabilities = {
    status: "verified",
    deploymentId: fixture.factory,
    funding: true,
    redemption: true,
    block: { number: "123", hash: id("head") },
  };
  assert.throws(() => portfolioPicks(fixture, timestamp, registered), /already registered/);
});

const available = { status: "available", description: "tradable" } as const;
test("failed read-only checks stop before the picker can submit", async () => {
  const picks = portfolioPicks(fixture, timestamp, lookup());
  const attempts: string[] = [];
  for (const blocked of picks) {
    await assert.rejects(
      selectPortfolio(
        picks,
        async (pick) => (pick === blocked ? { status: "unavailable", reason: "no route" } : available),
        async (pick) => {
          attempts.push(pick.address);
          return available;
        },
      ),
      /no route/,
    );
  }
  assert.deepEqual(attempts, []);
});

test("selects only the launch once and forwards the browser origin to route-register", async (t) => {
  const picks = portfolioPicks(fixture, timestamp, lookup());
  const origin = new URL("http://127.0.0.1:3000");
  const calls: Request[] = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = pageFetch(origin, async (input, init) => {
    calls.push(new Request(input, init));
    return Response.json({ status: "ready", block: 123, hash: id("ready") });
  });
  const checked: string[] = [];
  await selectPortfolio(
    picks,
    async (pick) => {
      checked.push(pick.address.toLowerCase());
      return pick === picks[0] ? { status: "registration_required" } : available;
    },
    async (pick) => {
      const result = await registerVaultRoute(
        {
          chainId: 31337,
          factory: fixture.factory,
          executor: toBeHex(15, 20),
          token: pick.address,
        },
        AbortSignal.timeout(1000),
      );
      assert.equal(result.status, "ready");
      return available;
    },
  );
  assert.deepEqual(checked, [...fixture.stocks, token]);
  assert.equal(calls.length, 1);
  const [request] = calls;
  assert.equal(request.url, origin.origin + "/api/v1/assets/route-register");
  assert.equal(request.headers.get("origin"), origin.origin);
  assert.equal(request.headers.get("content-type"), "application/json");
  assert.deepEqual(await request.json(), {
    chainId: 31337,
    factory: fixture.factory,
    executor: toBeHex(15, 20),
    token: picks[0].address,
  });
});
