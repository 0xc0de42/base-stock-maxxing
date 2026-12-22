import assert from "node:assert/strict";
import path from "node:path";
import { expect } from "@playwright/test";
import { Contract, getAddress } from "ethers";
import { decodeAssetLoadHttpResponseV2, decodeAssetLoadRequestV2 } from "@fusion/catalog-contracts";
import { observeAssetRows, assertNativeMarketMetrics } from "../../helpers/asset-observation.mts";
import { forkCase } from "./fixture.mts";
import { erc20, marketReference } from "./market-reference.mts";

const populated = getAddress(process.env.TEST_TRADED_MARKET ?? "0x2Cc69eE819b067a2a168bb08A3e82Cc40DfCCccC");
const empty = getAddress(process.env.TEST_EMPTY_MARKET ?? "0x46F767eBDa4a55CEFBD9a996Af4ccc3bDE12cCCc");

await forkCase(
  "M3",
  "Interrupt the current /api/v1/load source, recover it, then fail and recover a refresh on the same page and fork head.",
  "Initial failure shows an explicit unavailable state; refresh failure qualifies retained rows. Both markets recover canonical native price/supply/backing within 60 seconds, while independent chain evidence preserves positive traded turnover and a successful zero-turnover window.",
  async ({ origin, dir, manifest, rpc, result, page }) => {
    const head = await rpc.getBlock("latest");
    assert(head?.hash);
    const quote = new Contract(manifest.settlementToken, erc20, rpc);
    const markets = await Promise.all([populated, empty].map(async token => {
      const shares = new Contract(token, erc20, rpc);
      const [symbol, reference] = await Promise.all([
        shares.symbol({ blockTag: head.number }), marketReference(rpc, manifest, head, shares, quote),
      ]);
      assert(reference.liquidity > 0n && reference.spot > 0, `${symbol} needs a liquid canonical pricing pool`);
      return { token, symbol: String(symbol), reference };
    }));
    result.reference = { block: head.number, blockHash: head.hash, timestamp: head.timestamp,
      tradedMarket: markets[0], emptyMarket: markets[1] };
    const historyDescription = (market: typeof markets[number]) => `${market.symbol} at block ${head.number}, `
      + `timestamp ${head.timestamp}, cutoff ${market.reference.cutoffTimestamp}, first block ${market.reference.firstBlock}, `
      + `swaps ${market.reference.swaps.length}, raw share turnover ${market.reference.turnover}`;
    assert(markets[0].reference.turnover > 0n, "M3 needs a positive in-window trade: " + historyDescription(markets[0]));
    assert.equal(markets[1].reference.turnover, 0n, "M3 needs a zero-turnover window: " + historyDescription(markets[1]));
    assert.equal(markets[1].reference.swaps.length, 0, "The quiet pool must have no in-window Swap events.");
    result.contractChange = "Discover now displays typed unit value, supply value and backing from the unified load API. Native unit value is pool spot; NAV is separately labelled. The removed Volume column and browser-RPC history injection are replaced by current source-failure/retained-data recovery; independent pool price and positive/zero turnover assertions remain.";

    const tab = await page();
    await tab.setViewportSize({ width: 1440, height: 1000 });
    const observed = observeAssetRows(tab);
    const requests: { kind: string; outcome: "unavailable" | "forwarded" }[] = [];
    result.loadRequests = requests;
    let unavailable = true;
    const failure = { code: "ASSETS_UNAVAILABLE", sources: ["fusion", "clanker", "stocks"].map(source => ({
      source, status: "unavailable", reason: { kind: "some", value: "upstream-failure" },
      fetchedAtMs: { kind: "none" }, enumeration: "unknown", refresh: "idle",
    })) };
    assert.equal(decodeAssetLoadHttpResponseV2({ status: 503, body: failure }).kind, "ok");
    await tab.route("**/api/v1/load", async route => {
      const request = decodeAssetLoadRequestV2(route.request().postDataJSON());
      assert(request.kind === "ok");
      requests.push({ kind: request.value.kind, outcome: unavailable ? "unavailable" : "forwarded" });
      if (unavailable) return route.fulfill({ status: 503, json: failure });
      return route.continue();
    });
    await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
    const document = await tab.evaluateHandle(() => window.document);
    const table = tab.locator("#markets");
    const alert = table.getByRole("alert");
    await expect(alert).toContainText("No asset source is available right now.", { timeout: 60000 });
    await expect(table.locator("li[data-row-key]")).toHaveCount(0);
    assert(requests.some(request => request.outcome === "unavailable"));
    await table.screenshot({ path: path.join(dir, "initial-unavailable.png") });

    const row = (symbol: string) => table.getByRole("button", { name: "Open " + symbol, exact: true })
      .locator("xpath=ancestor::li");
    async function capture(deadline: number) {
      const values = [];
      for (const market of markets) {
        const visible = row(market.symbol);
        const current = await observed.market(visible, market.token, head!.number, rpc, Math.max(1, deadline - Date.now()));
        assert.deepEqual(current.block, { number: head!.number, hash: head!.hash });
        const metrics = await assertNativeMarketMetrics(visible, current.row, rpc, market.reference);
        values.push({ token: market.token, block: current.block, metrics, titles: current.titles });
      }
      return values;
    }
    const start = Date.now(), beforeResponses = observed.responses();
    unavailable = false;
    await alert.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(observed.responses, { timeout: 60000 }).toBeGreaterThan(beforeResponses);
    const restored = await capture(start + 60000);
    assert(Date.now() - start <= 60000);
    await expect(alert).toHaveCount(0);
    result.initialRecovery = { elapsedMs: Date.now() - start, values: restored };
    await table.screenshot({ path: path.join(dir, "initial-restored.png") });

    // A failed refresh must retain and visibly qualify the same measured observations.
    unavailable = true;
    await table.getByRole("button", { name: "Refresh", exact: true }).first().click();
    await expect(alert).toContainText("Showing the last loaded rows.", { timeout: 60000 });
    const retained = await capture(Date.now() + 60000);
    // An already-completing healthy response may update fetched-time prose at this same block.
    // Economic values and canonical provenance must remain identical; keep full titles as evidence.
    const measured = (values: typeof retained) => values.map(({ token, block, metrics }) => ({ token, block, metrics }));
    assert.deepEqual(measured(retained), measured(restored));
    result.retained = { message: await alert.innerText(), values: retained };
    assert(requests.some(request => request.kind === "refresh" && request.outcome === "unavailable"));
    await table.screenshot({ path: path.join(dir, "refresh-unavailable.png") });

    const retryStart = Date.now(), beforeRetry = observed.responses();
    unavailable = false;
    await alert.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(observed.responses, { timeout: 60000 }).toBeGreaterThan(beforeRetry);
    const recovered = await capture(retryStart + 60000);
    assert(Date.now() - retryStart <= 60000);
    await expect(alert).toHaveCount(0);
    result.refreshRecovery = { elapsedMs: Date.now() - retryStart, values: recovered };
    assert.equal(await document.evaluate(original => original === window.document), true);
    assert.equal((await rpc.getBlock("latest"))?.hash, head.hash);
    for (const market of markets) {
      const again = await marketReference(rpc, manifest, head, new Contract(market.token, erc20, rpc), quote);
      assert.equal(again.turnover, market.reference.turnover);
      assert.equal(again.spot, market.reference.spot);
    }
    await table.screenshot({ path: path.join(dir, "refresh-restored.png") });
  },
);
