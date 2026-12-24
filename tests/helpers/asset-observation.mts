import assert from "node:assert/strict";
import { expect, type Locator, type Page } from "@playwright/test";
import { Contract, parseUnits, type JsonRpcProvider } from "ethers";
import type { marketReference } from "../fork/cases/market-reference.mts";
import {
  ASSET_DESTINATIONS,
  assetDestinationQuery,
  assetQueryKey,
  decodeAssetLoadHttpResponseV2,
  type AssetLoadResponseV2,
  type AssetRow,
} from "@fusion/catalog-contracts";

export function deliveredRows(body: AssetLoadResponseV2): AssetRow[] {
  if (body.kind === "lookup" || body.kind === "check") return body.rows;
  if (body.kind === "totals") return [];
  if ("snapshot" in body) return body.snapshot.pages.flatMap(page => page.rows);
  return ASSET_DESTINATIONS.flatMap(name => {
    const destination = body.destinations[name];
    return destination.status === "ready" ? destination.snapshot.pages.flatMap(page => page.rows) : [];
  });
}

export function backingObservation(row: AssetRow) {
  assert.equal(row.execution.kind, "fork");
  if (row.execution.kind === "fork") {
    assert.equal(row.execution.sourceChainId, 8453);
    assert.equal(row.execution.chainId, 31337);
  }
  assert.equal(row.extension.kind, "fusion");
  assert(row.extension.kind === "fusion");
  const backing = row.extension.backing;
  assert.equal(backing.status, "available", "Current backing must be available, not a stale or missing value");
  assert(backing.status === "available");
  assert.equal(backing.context.block.kind, "some");
  assert(backing.context.block.kind === "some");
  assert.deepEqual(backing.context.block.value, backing.value.block);
  return backing;
}

/** These fork cases observe one default Discover query. Immutable page replies may fill
 * missing identities, but only a check or an accepted query/refresh may replace its metrics. */
function discoverObservations() {
  const rows = new Map<string, AssetRow>();
  let accepted: { identity: string; snapshotId: string; sequence: number } | undefined;
  return {
    rows,
    accept(body: AssetLoadResponseV2) {
      const snapshot = "snapshot" in body ? body.snapshot : "destinations" in body && body.destinations.discover.status === "ready"
        ? body.destinations.discover.snapshot : undefined;
      const query = body.kind === "check" ? body.query : snapshot?.query;
      if (!query || assetQueryKey(query) !== assetQueryKey(assetDestinationQuery(query.scope, "discover"))) return;
      const snapshotId = body.kind === "check" ? body.snapshotId : snapshot!.snapshotId;
      const execution = body.kind === "check" ? body.execution : snapshot!.execution;
      const identity = JSON.stringify([assetQueryKey(query), execution, body.epoch]);
      if (accepted && accepted.identity !== identity) {
        rows.clear();
        throw new Error("Observed Discover deployment, execution or server epoch changed during the case.");
      }
      const immutable = body.kind === "bootstrap" || body.kind === "hydrate" || body.kind === "continue";
      if (accepted) {
        if ((immutable || body.kind === "check") && snapshotId !== accepted.snapshotId) return;
        if (!immutable && body.sequence < accepted.sequence) return;
      }
      if (!accepted || body.kind === "query" || body.kind === "refresh") {
        rows.clear();
        accepted = { identity, snapshotId, sequence: immutable ? 0 : body.sequence };
      }
      // A late immutable reply may have a higher request sequence and older metrics.
      // It must not prevent an already-sent mutable check from being observed.
      if (!immutable) accepted.sequence = body.sequence;
      const delivered = body.kind === "check" ? body.rows : snapshot!.pages.flatMap(page => page.rows);
      for (const row of delivered) {
        const token = row.identity.address.toLowerCase();
        if (!immutable || !rows.has(token)) rows.set(token, row);
      }
    },
  };
}

/** Observe the same validated load contract the browser consumes. No RPC head is substituted for
 * a missing UI observation: the rendered exact-value/provenance title must match that response. */
export function observeAssetRows(page: Page) {
  const rows = new Map<string, AssetRow>();
  const discover = discoverObservations();
  const failures: string[] = [];
  const httpStatuses = new Map<number, number>();
  const responseKinds = new Map<string, number>();
  let responses = 0;
  page.on("response", async response => {
    if (new URL(response.url()).pathname !== "/api/v1/load") return;
    httpStatuses.set(response.status(), (httpStatuses.get(response.status()) ?? 0) + 1);
    if (response.status() !== 200) return;
    try {
      const decoded = decodeAssetLoadHttpResponseV2({ status: response.status(), body: await response.json() });
      assert(decoded.kind === "ok", "Browser received an invalid /api/v1/load contract");
      assert.equal(decoded.value.status, 200);
      if (decoded.value.status !== 200) return;
      for (const row of deliveredRows(decoded.value.body)) rows.set(row.identity.address.toLowerCase(), row);
      discover.accept(decoded.value.body);
      responseKinds.set(decoded.value.body.kind, (responseKinds.get(decoded.value.body.kind) ?? 0) + 1);
      responses++;
    } catch (error) {
      // An aborted page response is irrelevant; a decoded contract error remains a test failure.
      if (!page.isClosed()) failures.push(error instanceof Error ? error.message : String(error));
    }
  });
  return {
    rows,
    responses: () => responses,
    async market(visible: Locator, token: string, minimumBlock: number, rpc: JsonRpcProvider, timeout = 60000) {
      let observed: { row: AssetRow; block: { number: number; hash: string }; titles: string[] } | undefined;
      const diagnostic = { stage: "pending", observedBlock: null as number | null, titleCount: 0,
        valueMatched: false, blockMatched: false, renderedBlocks: [] as string[] };
      try {
        await expect.poll(async () => {
          Object.assign(diagnostic, { stage: "contract-failure", observedBlock: null, titleCount: 0,
            valueMatched: false, blockMatched: false, renderedBlocks: [] });
          const titles = await visible.locator("[title]:visible").evaluateAll(elements => elements.map(element => element.getAttribute("title") ?? ""));
          diagnostic.titleCount = titles.length;
          diagnostic.renderedBlocks = [...new Set(titles.flatMap(title => [...title.matchAll(/\bBlock (\d+)\./g)].map(match => match[1])))].slice(0, 6);
          assert.deepEqual(failures, []);
          const row = discover.rows.get(token.toLowerCase());
          diagnostic.stage = "row-missing";
          if (!row) return false;
          diagnostic.stage = "backing-unavailable";
          if (row.extension.kind !== "fusion" || row.extension.backing.status !== "available") return false;
          const backing = backingObservation(row);
          const block = { number: Number(backing.value.block.number), hash: backing.value.block.hash };
          assert(Number.isSafeInteger(block.number) && block.number > 0);
          diagnostic.observedBlock = block.number;
          diagnostic.stage = "behind-receipt";
          if (block.number < minimumBlock) return false;
          const exact = `Exact value ${backing.value.amount} ${backing.value.currency}.`;
          diagnostic.stage = "rendered-observation-mismatch";
          diagnostic.valueMatched = titles.some(title => title.includes(exact));
          diagnostic.blockMatched = titles.some(title => title.includes(`Block ${block.number}.`));
          if (!titles.some(title => title.includes(exact) && title.includes(`Block ${block.number}.`))) return false;
          observed = { row, block, titles };
          return true;
        }, { timeout, intervals: [100, 250, 500] }).toBe(true);
      } catch (error) {
        // Keep failure evidence useful without publishing titles, bodies, endpoints or request credentials.
        const detail = { minimumBlock, ...diagnostic, responses, http: [...httpStatuses], kinds: [...responseKinds], failures: failures.length };
        throw new Error(`${error instanceof Error ? error.message : "ASSET_OBSERVATION_FAILED"}\nASSET_OBSERVATION_DIAGNOSTIC ${JSON.stringify(detail)}`, { cause: error });
      }
      assert(observed);
      assert.equal((await rpc.getBlock(observed.block.number))?.hash, observed.block.hash,
        "Displayed backing must refer to the canonical fork block");
      return observed;
    },
  };
}

/** Native portfolios expose traded spot, token supply value and independent backing NAV.
 * Compare the transport values to raw V4 slot state, never to rounded display text. */
export async function assertNativeMarketMetrics(visible: Locator, row: AssetRow, rpc: JsonRpcProvider,
  reference: Awaited<ReturnType<typeof marketReference>>) {
  const backing = backingObservation(row), unit = row.valuation.primary, supply = row.supplyValue;
  assert(unit.status === "available" && supply.status === "available");
  assert.equal(unit.value.basis, "market-price");
  assert.equal(unit.value.valuationMethod, "native-pool-spot");
  assert.equal(supply.value.basis, "total-supply");
  assert(supply.value.basis === "total-supply");
  assert.equal(backing.value.coverage, "complete");
  assert.equal(unit.value.currency, "USDC");
  assert.equal(supply.value.currency, "USDC");
  assert.equal(backing.value.currency, "USDC");
  assert.deepEqual(unit.context.block, backing.context.block);
  assert.deepEqual(supply.value.block, backing.value.block);
  const rawSupply = BigInt(supply.value.supply.raw);
  assert(rawSupply > 0n);
  const at = { blockTag: Number(backing.value.block.number) };
  const [chainSupply, outstanding] = await Promise.all([
    new Contract(row.identity.address, ["function totalSupply() view returns(uint256)"], rpc).totalSupply(at),
    new Contract(String(reference.vault), ["function outstandingSupply() view returns(uint256)"], rpc).outstandingSupply(at),
  ]);
  assert.equal(rawSupply, chainSupply);
  assert.equal(rawSupply, reference.supply);
  assert.equal(supply.value.supply.decimals, 18);
  assert.equal(Number(reference.decimals), 18);
  assert.equal(Number(reference.quoteDecimals), 6);
  assert.equal(reference.token.toLowerCase(), row.identity.address.toLowerCase());
  const square = reference.sqrtPriceX96 ** 2n, q192 = 1n << 192n;
  const token0 = String(reference.currency0).toLowerCase() === row.identity.address.toLowerCase();
  const numerator = token0 ? square : q192, denominator = token0 ? q192 : square;
  // Exact rational conversion from raw share/USDC units to eighteen decimal transport precision.
  const spot = numerator * 10n ** 30n / denominator;
  const supplyValue = numerator * rawSupply * 10n ** 12n / denominator;
  assert(spot > 0n && supplyValue > 0n, "The independently liquid native market has positive price and supply value");
  assert.equal(parseUnits(unit.value.amount, 18), spot);
  assert.equal(parseUnits(supply.value.amount, 18), supplyValue);
  const nav = row.valuation.alternatives.find(observation =>
    observation.status === "available" && observation.value.basis === "nav-per-share");
  assert(nav?.status === "available" && outstanding > 0n);
  assert.deepEqual(nav.context.block, backing.context.block);
  assert.equal(nav.value.currency, "USDC");
  assert.equal(parseUnits(nav.value.amount, 18), parseUnits(backing.value.amount, 6) * 10n ** 30n / outstanding);
  const metrics = [unit, supply, backing];
  const labels = ["Unit value", "Supply value", "Vault backing"];
  const cells = visible.locator(":scope > span[title]:visible");
  await expect(cells).toHaveCount(metrics.length);
  const values: Record<string, string> = {};
  for (const [index, metric] of metrics.entries()) {
    const cell = cells.nth(index);
    await expect(cell).toHaveAttribute("title", new RegExp(`Block ${backing.value.block.number}\\.`));
    const title = await cell.getAttribute("title");
    assert(title?.includes(`Exact value ${metric.value.amount} ${metric.value.currency}`));
    const text = await cell.innerText();
    assert(!text.startsWith("—") && text.includes("USDC"), text);
    if (index < 2) assert(!/^0(?:\.0+)? USDC(?:\s|$)/.test(text), "Positive market values must not be displayed as zero");
    values[labels[index]] = text;
  }
  return { values, rawSupply, outstanding, backing: backing.value.amount, nav: nav.value.amount,
    spot: unit.value.amount, supplyValue: supply.value.amount };
}
