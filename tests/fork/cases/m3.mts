import { recordValue, arrayValue } from "../../helpers/assert-values.cts";
import { emptyCatalogPage } from "./catalog-fixture.cts";
import assert from "node:assert/strict";
import path from "node:path";
import { expect, Locator } from "@playwright/test";
import { Addressable, Contract, getAddress, id } from "ethers";
import { forkCase } from "./fixture.mts";
import { erc20, marketReference } from "./market-reference.mts";

const populated = getAddress(
  process.env.TEST_TRADED_MARKET ??
    "0x2Cc69eE819b067a2a168bb08A3e82Cc40DfCCccC",
);
const empty = getAddress(
  process.env.TEST_EMPTY_MARKET ?? "0x46F767eBDa4a55CEFBD9a996Af4ccc3bDE12cCCc",
);
const swapTopic = id(
  "Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)",
);

await forkCase(
  "M3",
  "Interrupt pool swap-history reads while spot reads succeed, then restore each pool on the same page and fork head.",
  "The traded pool recovers its independently measured positive volume within 60 seconds. A successful empty window displays zero.",
  async ({ origin, dir, manifest, rpc, result, page }) => {
    const head = await rpc.getBlock("latest");
    const quote = new Contract(manifest.settlementToken, erc20, rpc);
    async function market(token: string | Addressable) {
      const shares = new Contract(token, erc20, rpc);
      const [symbol, reference] = await Promise.all([
        shares.symbol({ blockTag: head!.number }),
        marketReference(rpc, manifest, head, shares, quote),
      ]);
      return { symbol, reference };
    }
    let tradedMarket, emptyMarket;
    try {
      [tradedMarket, emptyMarket] = await Promise.all([
        market(populated),
        market(empty),
      ]);
      for (const { symbol, reference } of [tradedMarket, emptyMarket]) {
        assert(
          reference.liquidity > 0n,
          symbol + " needs active liquidity for a visible spot price",
        );
      }
    } catch (error) {
      result.status = "blocked";
      throw new Error(
        "Independent fork reference unavailable: " +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    assert(tradedMarket.reference.turnover > 0n);
    assert.equal(emptyMarket.reference.turnover, 0n);
    const evidenceReference = (result.reference = {
      block: head!.number,
      blockHash: head!.hash,
      timestamp: head!.timestamp,
      tradedMarket,
      emptyMarket,
    });
    type HistoryRequest = {
      poolId: string;
      fromBlock: number;
      toBlock: number;
      outcome?: string;
      logs?: number;
    };
    const historyRequests: HistoryRequest[] = [];
    const actual: Record<
      string,
      {
        block: number;
        price: string;
        volume: string;
        observedAt: number;
        elapsedMs?: number;
      }
    > = {};
    Object.assign(result, { account: null, historyRequests, actual });
    const tab = await page();
    await tab.setViewportSize({ width: 1440, height: 1000 });
    await tab.route("**/api/assets?**", emptyCatalogPage);
    const poolIds = [tradedMarket, emptyMarket].map(
      (market) => market.reference.poolId,
    );
    const unavailable = new Set(poolIds);
    await tab.route("**/api/rpc", async (route) => {
      const body = route.request().postDataJSON();
      const batch = Array.isArray(body);
      const calls = batch ? body : [body];
      const targeted = new Map();
      const responses = [];
      const forwarded = [];
      for (const call of calls) {
        const filter = call.params?.[0];
        const poolId = filter?.topics?.[1];
        if (
          call.method === "eth_getLogs" &&
          filter?.address?.toLowerCase() ===
            tradedMarket.reference.manager.toLowerCase() &&
          filter.topics[0] === swapTopic &&
          poolIds.includes(poolId)
        ) {
          const request: HistoryRequest = {
            poolId,
            fromBlock: Number(BigInt(filter.fromBlock)),
            toBlock: Number(BigInt(filter.toBlock)),
          };
          historyRequests.push(request);
          targeted.set(call.id, request);
          if (unavailable.has(poolId)) {
            request.outcome = "outage";
            responses.push({
              jsonrpc: "2.0",
              id: call.id,
              error: {
                code: -32000,
                message: "Pool swap history temporarily unavailable",
              },
            });
            continue;
          }
        }
        forwarded.push(call);
      }
      if (!targeted.size) return route.continue();
      if (forwarded.length) {
        const upstream = await route.fetch({
          postData: batch ? forwarded : forwarded[0],
        });
        assert(upstream.ok(), "App RPC returned HTTP " + upstream.status());
        const reply = await upstream.json();
        for (const entry of batch ? reply : [reply]) {
          const request = targeted.get(entry.id);
          if (request) {
            request.outcome = entry.error ? "rpc-error" : "restored";
            request.logs = entry.result?.length;
          }
          responses.push(entry);
        }
      }
      await route.fulfill({ json: batch ? responses : responses[0] });
    });

    await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
    const table = tab.locator("#markets");
    const header = table
      .getByRole("button", { name: "Price", exact: true })
      .locator("..");
    await expect(header).toBeVisible({ timeout: 60000 });
    const labels = await header.locator(":scope > *").allTextContents();
    for (const label of ["Price", "Volume"]) assert(labels.includes(label));
    const row = (symbol: string) =>
      table
        .getByRole("button", { name: "Buy " + symbol + " · 10", exact: true })
        .locator("xpath=ancestor::li");
    async function capture(row: Locator) {
      return row.evaluate((li, headings) => {
        const cells = [...li.children].filter(
          (el) => el.tagName === "SPAN" && el.getClientRects().length,
        );
        if (cells.length !== headings.length)
          throw new Error("Cannot pair row cells with visible headings");
        return {
          block: Number(li.dataset.marketBlock),
          price: (
            cells[headings.indexOf("Price")] as HTMLElement
          ).innerText.trim(),
          volume: (
            cells[headings.indexOf("Volume")] as HTMLElement
          ).innerText.trim(),
        };
      }, labels);
    }
    type MarketReference = Awaited<ReturnType<typeof market>>;
    async function observe(
      market: MarketReference,
      volume: string,
      name: string,
      deadline = Date.now() + 60000,
    ) {
      const visible = row(market.symbol);
      const expected = {
        block: head!.number,
        price: market.reference.expected.Price,
        volume,
      };
      try {
        await expect
          .poll(() => capture(visible), {
            intervals: [100, 250, 500],
            timeout: Math.max(1, deadline - Date.now()),
          })
          .toEqual(expected);
      } finally {
        actual[name] = { ...(await capture(visible)), observedAt: Date.now() };
        await table.screenshot({ path: path.join(dir, name + ".png") });
      }
    }
    for (const [market, name] of [
      [tradedMarket, "traded-outage"],
      [emptyMarket, "empty-outage"],
    ] as const) {
      await observe(market, "—", name);
      assert(
        historyRequests.some(
          (request) =>
            request.poolId === market.reference.poolId &&
            request.outcome === "outage",
        ),
      );
    }
    for (const [market, name] of [
      [tradedMarket, "traded-restored"],
      [emptyMarket, "empty-restored"],
    ] as const) {
      const start = Date.now();
      unavailable.delete(market.reference.poolId);
      await observe(
        market,
        market.reference.expected.Volume,
        name,
        start + 60000,
      );
      const elapsed = actual[name].observedAt - start;
      actual[name].elapsedMs = elapsed;
      assert(elapsed <= 60000, name + " exceeded 60 seconds");
      const reads = historyRequests.filter(
        (request) =>
          request.poolId === market.reference.poolId &&
          request.outcome === "restored",
      );
      assert(reads.length > 0);
      assert(reads.some((request) => request.toBlock === head!.number));
      assert.equal(
        reads.some((request) => (request.logs ?? 0) > 0),
        market === tradedMarket,
      );
    }
    assert.equal((await rpc.getBlock("latest"))!.hash, head!.hash);
  },
);
