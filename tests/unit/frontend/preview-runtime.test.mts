import assert from "node:assert/strict";
import test from "node:test";
import { formatUnits } from "ethers";
import { ASSET_DESTINATIONS, assetDestinationQuery, type AssetLoadRequestV2 } from "@fusion/catalog-contracts";
import { rowImage } from "../../../frontend/src/fusion/assetTable/cells.ts";
import { createAssetClient } from "../../../frontend/src/fusion/assets/client.ts";
import { checkIndexBasketEligibility } from "../../../frontend/src/fusion/index/basketEligibility.ts";
import { creationMatches } from "../../../frontend/src/fusion/index/client.ts";
import { runIndexQuickBuy } from "../../../frontend/src/fusion/index/quickBuy.ts";
import { feesComplete } from "../../../frontend/src/fusion/index/vaultFees.ts";
import { createPreviewFetch } from "../../../frontend/src/fusion/preview/network.ts";
import { createPreview } from "../../../frontend/src/fusion/preview/runtime.ts";

const ORIGIN = "https://preview.example";
const NOW = 1_790_000_000;
const setup = () => {
  const preview = createPreview(NOW, 0);
  const assets = createAssetClient(createPreviewFetch(preview.market, ORIGIN));
  const scope = { chainId: 8453, deploymentId: preview.client.manifest.contracts.factory.toLowerCase() };
  const read = async (request: AssetLoadRequestV2) => {
    const result = await assets.read(request, new AbortController().signal);
    assert.equal(result.kind, "ok", JSON.stringify(result));
    return result.kind === "ok" ? result.value : assert.fail();
  };
  const vault = (symbol: string) => [...preview.market.vaults.values()].find(item => item.symbol === symbol) ?? assert.fail(symbol);
  return { ...preview, read, assetScope: scope, vault };
};
const previewSigner = async (wallet: ReturnType<typeof createPreview>["wallet"]) => {
  const signer = await wallet.signer();
  return signer.kind === "ok" ? signer.value : assert.fail(signer.error.message);
};
const fees = { depositPercent: "2", withdrawalPercent: "2", accumulationPercent: "70" };
const launch = { name: "My mix", symbol: "MIX", description: "", metadataURI: "data:application/json,%7B%7D", budgetUsdc: "5", slippagePercent: "1", draftId: "draft", fees };

test("every launch tab and Discover start with sample rows, and scrolling reaches the last one", async () => {
  const { market, read, assetScope: scope } = setup();
  const first = await read({ version: 2, kind: "bootstrap", scope });
  if (first.kind !== "bootstrap") return assert.fail();
  for (const name of ASSET_DESTINATIONS) {
    const entry = first.destinations[name];
    assert.ok(entry.status === "ready" && (entry.snapshot.pages[0]?.rows.length ?? 0) >= 40, name);
  }
  for (const listing of [first.destinations.clanker, first.destinations.stocks]) {
    assert.equal(listing.status, "ready");
    for (const row of listing.snapshot.pages.flatMap(page => page.rows)) {
      assert.deepEqual(row.capabilities, {
        status: "verified", deploymentId: scope.deploymentId, funding: true, redemption: true,
        block: { number: String(market.block.number), hash: market.block.hash },
      });
    }
  }
  const { all } = first.destinations;
  if (all.status !== "ready") return assert.fail();
  const seen = all.snapshot.pages.flatMap(page => page.rows.map(row => row.identity.address));
  let cursor = all.snapshot.nextCursor;
  while (cursor.kind === "some") {
    const next = await read({ version: 2, kind: "continue", query: all.snapshot.query, snapshotId: all.snapshot.snapshotId, cursor: cursor.value, count: 1 });
    if (next.kind !== "continue") return assert.fail();
    seen.push(...next.snapshot.pages.flatMap(page => page.rows.map(row => row.identity.address)));
    cursor = next.snapshot.nextCursor;
  }
  assert.deepEqual({ kind: "some", value: seen.length }, all.snapshot.total);
  assert.equal(new Set(seen).size, seen.length);
});

test("sample rows show only images served by the preview itself, including the nine listed stocks", async () => {
  const { market, read, assetScope: scope } = setup();
  const addresses = [...market.tokens.values(), ...market.vaults.values()].map(item => item.address);
  const images: string[] = [];
  for (let i = 0; i < addresses.length; i += 10) {
    const found = await read({ version: 2, kind: "lookup", scope, addresses: addresses.slice(i, i + 10) });
    if (found.kind !== "lookup") return assert.fail();
    for (const row of found.rows) {
      const image = rowImage(row);
      if (image.kind === "some") images.push(image.value);
    }
  }
  assert.deepEqual(images.filter(image => !/^\/(cstocks|demo-images)\//.test(image)), []);
  assert.equal(images.filter(image => image.startsWith("/cstocks/")).length, 9);
});

test("a launch spends the reviewed amount, joins every list first and can be bought and sold out", async () => {
  const { market, client, wallet, read, assetScope: scope, vault } = setup();
  const account = market.account, signer = await previewSigner(wallet), before = market.usdc;
  const picks = [{ address: [...market.tokens.values()][0]!.address, weight: "60" }, { address: vault("LEAD5").address, weight: "40" }];
  for (const { address } of picks)
    assert.equal((await checkIndexBasketEligibility({ client, block: market.block, token: address, count: 2, signal: new AbortController().signal })).status, "available");
  const quote = await client.prepareCreate(account, { ...launch, picks });
  assert.equal(client.manifest.executionVersion, 5);
  assert.ok(creationMatches(quote, fees));
  assert.ok(quote.nestedFees && quote.nestedFees.childTotal > 0n);
  const evidence = await client.executeLaunch(quote, signer, () => {}, () => true);
  assert.equal(before - market.usdc, quote.fees?.gross);
  assert.equal(market.shares(evidence.share), quote.shares);
  for (const name of ["discover", "fusion", "all"] as const) {
    const listed = await read({ version: 2, kind: "query", query: assetDestinationQuery(scope, name) });
    assert.equal(listed.kind === "query" && listed.snapshot.pages[0]?.rows[0]?.metadata.symbol, "MIX", name);
  }
  const buy = await client.prepareDeposit(account, evidence.share, "1000", "1");
  assert.ok(feesComplete(buy.fees) && buy.estimatedUsdc <= buy.maxUsdc);
  await client.execute({ q: buy, signer });
  const held = market.shares(evidence.share);
  assert.equal(held, quote.shares + buy.shares);
  const sell = await client.prepareRedeem({ account, address: evidence.share, sharesText: formatUnits(held, 18), slippage: "1" });
  assert.equal(sell.fees?.accumulation, 0n);
  const funds = market.usdc;
  await client.execute({ q: sell, signer });
  assert.equal(market.shares(evidence.share), 0n);
  assert.equal(market.usdc - funds, sell.estimatedUsdc);
  assert.ok(market.usdc < before, "fees make a round trip cost money");
});

test("a quick buy passes the app's own review and receipt checks and updates the listed metrics", async () => {
  const { market, client, wallet, read, assetScope: scope, vault } = setup();
  const target = vault("BLEND"), query = assetDestinationQuery(scope, "discover");
  const listed = await read({ version: 2, kind: "query", query });
  if (listed.kind !== "query") return assert.fail();
  const result = await runIndexQuickBuy({ client, input: { account: market.account, token: target.address, amount: "250", slippage: "1" }, signer: wallet.signer, report: () => {}, isCurrent: () => true, review: async () => "confirm" });
  assert.ok(result.kind === "ok" && result.value.received === market.shares(target.address) && result.value.spent <= 250_000_000n);
  const { snapshot } = listed;
  const check = await read({ version: 2, kind: "check", query, snapshotId: snapshot.snapshotId, dataRevision: snapshot.dataRevision, orderRevision: snapshot.orderRevision, addresses: [target.address] });
  assert.ok(check.kind === "check" && check.status === "metrics" && check.rows.length === 1);
});

test("trades keep a vault's value per share for other holders and never lower it", async () => {
  const { market, client, wallet, vault } = setup();
  const target = vault("GRAD7"), nav = () => market.backing(target) * 10n ** 18n / target.supply, start = nav();
  await client.execute({ q: await client.prepareDeposit(market.account, target.address, "5000", "1"), signer: await previewSigner(wallet) });
  const bought = nav();
  assert.ok(bought >= start);
  await client.execute({ q: await client.prepareRedeem({ account: market.account, address: target.address, sharesText: "100", slippage: "1" }), signer: await previewSigner(wallet) });
  assert.ok(nav() >= bought);
});

test("amounts the wallet does not have and unknown vaults are refused", async () => {
  const { market, client, backend, vault } = setup();
  await assert.rejects(client.prepareDeposit(market.account, vault("GRAD7").address, "10000001", "1"), /too low/);
  await assert.rejects(client.prepareRedeem({ account: market.account, address: vault("GRAD7").address, sharesText: "501", slippage: "1" }), /wallet balance/);
  const missing = await backend.loadTokenSnapshot?.({ chainId: 8453, address: market.account }, market.account);
  assert.ok(missing?.kind === "error" && missing.error.code === "NOT_FOUND");
  const opened = await backend.loadTokenSnapshot?.({ chainId: 8453, address: vault("GRAD7").address }, market.account);
  assert.equal(opened?.kind === "ok" && opened.value.live?.markets[0]?.userShares, 500n * 10n ** 18n);
});

test("the preview never sends a request", async context => {
  const network = context.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected request"); });
  const { market, client, wallet, vault } = setup();
  const previewFetch = createPreviewFetch(market, ORIGIN);
  await client.execute({ q: await client.prepareDeposit(market.account, vault("GRAD7").address, "10", "1"), signer: await previewSigner(wallet) });
  assert.equal(await client.provider.getBalance(market.account), market.eth);
  await assert.rejects(client.provider.getLogs({}), /does not answer/);
  for (const url of ["/api/rpc", "/api/config", "https://example.com/"]) await assert.rejects(previewFetch(new URL(url, ORIGIN)), TypeError);
  assert.equal(network.mock.callCount(), 0);
});
