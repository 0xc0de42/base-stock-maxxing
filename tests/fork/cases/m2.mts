import {
  stringValue,
} from "../../helpers/assert-values.cts";
import assert from "node:assert/strict";
import type { AssetRow } from "@fusion/catalog-contracts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, Locator } from "@playwright/test";
import {
  AbiCoder,
  Block,
  Contract,
  ContractRunner,
  Interface,
  JsonRpcProvider,
  ZeroAddress,
  keccak256,
} from "ethers";
import { forkCase } from "./fixture.mts";
import pricing from "../../../frontend/test/fixtures/clanker-v3-pricing-fork.json" with { type: "json" };
import { FixtureManifest } from "./config.mts";
import { catalogRowSchema, decodeAssetLoadRequestV2, none, some } from "@fusion/catalog-contracts";
import { catalogToken } from "../../helpers/catalog-snapshot.mts";
import { installAssetLoadFixture } from "../../helpers/asset-load-fixture.mts";
import { observeAssetRows } from "../../helpers/asset-observation.mts";

const { token, key } = pricing.v4;
const factory = "0xE85A59c628F7d27878ACeB4bf3b35733630083a9";
const bridgeFactory = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const logo =
  "https://clankerworld.mypinata.cloud/ipfs/bafkreid33lrlhmaav2n2osqexow525o6s3j5eqh4lwr5xhqvcxep2gd7cy";
const logoSHA256 =
  "7bdae2b3b000ae9ba74a04bbaddd75de96d3d240fc5da3db9e1515c8fd187f16";
const fake = {
  priceUsd: 876543.21,
  marketCapUsd: 7654321000000,
  volume24hUsd: 654321000000,
  liquidityUsd: 543210000,
  changes: [411, 422, 433, 444],
};
const coder = AbiCoder.defaultAbiCoder();
const poolId = keccak256(
  coder.encode(
    ["address", "address", "uint24", "int24", "address"],
    [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
  ),
);
const stateSlot = keccak256(coder.encode(["bytes32", "uint256"], [poolId, 6n]));
const swap = new Interface([
  "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
]);
const erc20 = [
  "function decimals() view returns(uint8)",
  "function totalSupply() view returns(uint256)",
  "function symbol() view returns(string)",
  "function name() view returns(string)",
];

async function reference(
  rpc: JsonRpcProvider,
  manifest: FixtureManifest,
  head: Block | null,
) {
  const at = { blockTag: head!.number };
  const quote = new Contract(manifest.settlementToken, erc20, rpc);
  const shares = new Contract(token, erc20, rpc);
  const registry = new Contract(
    factory,
    [
      "function deploymentInfoForToken(address) view returns(address token,address hook,address locker)",
    ],
    rpc,
  );
  const v3 = new Contract(
    bridgeFactory,
    ["function getPool(address,address,uint24) view returns(address)"],
    rpc,
  );
  const fusion = new Contract(
    manifest.contracts.factory,
    ["function vaultOf(address) view returns(address)"],
    rpc,
  );
  const [vault, name, symbol, decimals, quoteDecimals, supply] =
    await Promise.all([
      fusion.vaultOf(token, at),
      shares.name(at),
      shares.symbol(at),
      shares.decimals(at),
      quote.decimals(at),
      shares.totalSupply(at),
    ]);
  assert.equal(vault, ZeroAddress);
  const expectedKey = [
    key.currency0,
    key.currency1,
    BigInt(key.fee),
    BigInt(key.tickSpacing),
    key.hooks,
  ];
  const registration = await registry.deploymentInfoForToken(token, at);
  assert.equal(registration.token, token);
  assert.equal(registration.hook, key.hooks);
  const locker = new Contract(
    registration.locker,
    [
      "function tokenRewards(address) view returns(tuple(address token,tuple(address,address,uint24,int24,address) poolKey,uint256 positionId,uint256 numPositions,uint16[],address[],address[]))",
    ],
    rpc,
  );
  const registered = await locker.tokenRewards(token, at);
  assert.equal(registered.token, token);
  assert.deepEqual([...registered.poolKey], expectedKey);
  const bridgeAddress = await v3.getPool(key.currency1, quote.target, 500, at);
  const bridge = new Contract(
    bridgeAddress,
    [
      "function token0() view returns(address)",
      "function token1() view returns(address)",
      "function slot0() view returns(uint160,int24,uint16,uint16,uint16,uint8,bool)",
      "function liquidity() view returns(uint128)",
    ],
    rpc,
  );
  assert.equal(await bridge.token0(at), key.currency1);
  assert.equal(await bridge.token1(at), quote.target);
  assert.equal(key.currency0, token);
  const manager = manifest.native.poolManager;
  async function readSpot(block: number) {
    const [state, liquidity, bridgeSlot, bridgeLiquidity] = await Promise.all([
      rpc!.getStorage(manager, stateSlot, block),
      rpc!.getStorage(manager, BigInt(stateSlot) + 3n, block),
      bridge.slot0({ blockTag: block }),
      bridge.liquidity({ blockTag: block }),
    ]);
    const sqrt = BigInt(state) & ((1n << 160n) - 1n);
    if (!(sqrt && BigInt(liquidity) && bridgeSlot[0] && bridgeLiquidity))
      return { block, price: undefined };
    const rawRatio = Number((sqrt * bridgeSlot[0]) ** 2n) / Number(1n << 384n);
    return {
      block,
      candidateSqrtPriceX96: sqrt,
      bridgeSqrtPriceX96: bridgeSlot[0],
      price: rawRatio * 10 ** Number(decimals - quoteDecimals),
    };
  }
  const current = await readSpot(head!.number);
  assert(
    current.price! > 0,
    "The current block must have liquid pricing pools",
  );
  const deployment = await rpc!.getBlock(manifest.deploymentBlock);
  const history = [],
    historicalPrices = new Map();
  for (const hours of [1, 4, 12, 24]) {
    const cutoff = head!.timestamp - 3600 * hours;
    let low = deployment!.number,
      high = head!.number;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if ((await rpc!.getBlock(mid))!.timestamp <= cutoff) low = mid;
      else high = mid;
    }
    if (deployment!.timestamp > cutoff) {
      history.push({
        hours,
        cutoff,
        previous: { block: low },
        fullWindow: false,
        change: null,
      });
      continue;
    }
    if (!historicalPrices.has(low)) {
      const previous = await readSpot(low).catch((error) => {
        if (error.code !== "UNKNOWN_ERROR" && error.code !== "CALL_EXCEPTION")
          throw error;
        return {
          block: low,
          error:
            error.info?.error?.message ?? error.error?.message ?? error.message,
        };
      });
      historicalPrices.set(low, previous);
    }
    const previous = historicalPrices.get(low);
    history.push({
      hours,
      cutoff,
      previous,
      fullWindow: deployment!.timestamp <= cutoff,
      change:
        previous.price === undefined
          ? null
          : (current.price! / previous.price - 1) * 100,
    });
  }
  const last = history.at(-1);
  const first = last!.fullWindow
    ? last!.previous.block + 1
    : deployment!.number;
  let turnover = 0n;
  const swaps = [];
  for (let from = first; from <= head!.number; from += 2000) {
    const logs = await rpc!.getLogs({
      address: manager,
      topics: [swap.getEvent("Swap")!.topicHash, poolId],
      fromBlock: from,
      toBlock: Math.min(from + 1999, head!.number),
    });
    for (const log of logs) {
      const amount = swap.parseLog(log)!.args.amount0;
      turnover += amount < 0n ? -amount : amount;
      swaps.push({
        hash: log.transactionHash,
        block: log.blockNumber,
        index: log.index,
        signedAmount: amount,
      });
    }
  }
  return {
    token,
    name,
    symbol,
    decimals,
    quoteDecimals,
    vault,
    manager,
    poolId,
    bridgeAddress,
    hash: head!.hash,
    timestamp: head!.timestamp,
    current,
    history,
    supply,
    supplyValue: (Number(supply) / 10 ** Number(decimals)) * current.price!,
    firstBlock: first,
    swaps,
    turnover,
    volume: (Number(turnover) / 10 ** Number(decimals)) * current.price!,
  };
}

function checkDisplayed(text: unknown, expected: number | null) {
  if (expected == null) return assert.equal(text, "—");
  const match = /^([+−-]?[\d,]+(?:\.\d+)?)([KMB]?)(?: USD| USDC|%)?$/.exec(
    stringValue(text),
  );
  assert(match, `Unexpected formatted market number: ${text}`);
  const scale = { "": 1, K: 1e3, M: 1e6, B: 1e9 }[match[2]];
  const number =
    Number(match[1].replaceAll(",", "").replace("−", "-")) * scale!;
  const precision = match[1].split(".")[1]?.length ?? 0;
  assert(
    Math.abs(number - expected) <= (0.500001 * scale!) / 10 ** precision,
    `${text} differs from ${expected}`,
  );
  if (expected > 0)
    assert(number > 0, "Available positive metric rendered as zero");
}

await forkCase(
  "M2",
  "Search the current picker by a real Clanker address with deliberately false provider-reported metrics, retaining independent fork references.",
  "Discover remains registry-only. The picker preserves metadata and explicitly qualifies provider values, unknown history coverage and unverified supply; those values never masquerade as fork-derived prices.",
  async ({ origin, dir, rpc, manifest, result, page }) => {
    const head = await rpc.getBlock("latest");
    const chain = await reference(rpc, manifest, head);
    result.reference = chain;
    // The content-addressed original can also be supplied locally for an offline run.
    let imageBytes;
    if (process.env.M2_LOGO_FILE)
      imageBytes = await readFile(process.env.M2_LOGO_FILE);
    else {
      const response = await fetch(logo, {
        signal: AbortSignal.timeout(15000),
      });
      assert(response.ok, "The pinned Clanker logo must be available");
      imageBytes = Buffer.from(await response.arrayBuffer());
    }
    assert.equal(
      createHash("sha256").update(imageBytes).digest("hex"),
      logoSHA256,
    );
    assert.equal(manifest.venue, "clanker");
    const observedAtMs = Date.now();
    const context = { source: "clanker", fetchedAtMs: observedAtMs, measuredAtMs: none(), block: none() };
    const asset = catalogRowSchema.parse({
      ...catalogToken({ token, name: stringValue(chain.name), symbol: stringValue(chain.symbol) }),
      logoUrl: some(logo),
      price: { status: "available", value: { amount: fake.priceUsd, unit: "USD" }, context },
      volume: { status: "available", value: { amount: fake.volume24hUsd, unit: "USD",
        interval: { startMs: observedAtMs - 86_400_000, endMs: observedAtMs, coverage: "unknown" } }, context },
      supplyValueUsd: { status: "available", value: { amount: fake.marketCapUsd, unit: "USD" }, context },
      reportedChanges: [1, 4, 12, 24].map((windowHours, index) => ({ status: "available",
        value: { windowHours, amount: fake.changes[index], unit: "percentage-points", coverage: "unknown" }, context })),
    });
    // The unified picker intentionally displays qualified provider observations;
    // it no longer replaces them with browser-side pool price/volume aggregation.
    // Keep the independently read registered pool and every historical reference.
    assert.notEqual(chain.current.price, fake.priceUsd);
    assert.notEqual(chain.supplyValue, fake.marketCapUsd);
    result.catalog = asset;
    const evidenceQueries: string[] = (result.queries = []);
    const invalidRequests: string[] = [];
    const tab = await page();
    const observed = observeAssetRows(tab);
    await tab.setViewportSize({ width: 1440, height: 1000 });
    await tab.route(logo, (route) =>
      route.fulfill({ body: imageBytes, contentType: "image/webp" }),
    );
    tab.on("request", request => {
      if (new URL(request.url()).pathname !== "/api/v1/load") return;
      const decoded = decodeAssetLoadRequestV2(request.postDataJSON());
      if (decoded.kind === "error") { invalidRequests.push("Invalid asset load request"); return; }
      if ("query" in decoded.value) evidenceQueries.push(decoded.value.query.filters.search);
    });
    await installAssetLoadFixture(tab, origin.href, [asset]);
    await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
    const table = tab.locator("#markets");
    await expect(table.locator("li").first()).toBeVisible({ timeout: 60000 });
    await expect(table.getByText(chain.symbol, { exact: true })).toHaveCount(0);
    const logoLoaded = async (element: Locator) => {
      const img = element.locator("img");
      await expect(img).toHaveAttribute("src", logo);
      await expect
        .poll(() =>
          img.evaluate(
            (image) =>
              image instanceof HTMLImageElement &&
              image.complete &&
              image.naturalWidth > 0,
          ),
        )
        .toBe(true);
    };
    await tab
      .getByRole("button", { name: "Launch a market", exact: true })
      .first()
      .click();
    await tab.getByRole("button", { name: "02 Vault", exact: true }).click();
    const picker = tab.locator("#launch-assets");
    await picker
      .getByRole("button", { name: "Clanker", exact: true })
      .click();
    await picker.locator("input").first().fill(token);
    await expect.poll(() => evidenceQueries.some(query => query.toLowerCase() === token.toLowerCase()), { timeout: 60000 }).toBe(true);
    const found = picker.locator("tbody tr[data-row-key]");
    await expect(found).toHaveCount(1);
    await expect(found.getByTitle(token, { exact: true })).toBeVisible();
    await expect(found.getByText(chain.symbol, { exact: true })).toBeVisible();
    await expect(found.getByTitle(chain.name, { exact: true })).toBeVisible();
    await logoLoaded(found);
    await expect(found.locator("td").last()).toContainText("USD", {
      timeout: 60000,
    });
    const snapshotBlock = await found.evaluate((el) =>
      Number(el.closest<HTMLElement>("[data-live-block]")!.dataset.liveBlock),
    );
    assert.equal(snapshotBlock, head!.number);
    const headers = await picker.locator("th").allTextContents(),
      cells = await found.locator("td").allInnerTexts();
    assert.equal(headers.length, cells.length);
    const evidenceAddressSearch = (result.addressSearch = {
      block: snapshotBlock,
      query: token,
      logoSHA256,
      values: Object.fromEntries(
        headers.map((heading, i) => [heading, cells[i].trim()]),
      ),
    });
    const metric = (label: string) => {
      const column = headers.findIndex(heading => heading.trim() === label);
      assert(column >= 0, `Missing current picker column: ${label}`);
      return found.locator("td").nth(column).locator("span[title]");
    };
    for (const [label, expected, exact] of [
      ["Unit value", fake.priceUsd, `Exact value ${fake.priceUsd} USD; method provider-market.`],
      ["24h", fake.changes[3], `Exact change ${fake.changes[3]} percentage points.`],
      ["Volume 24h", fake.volume24hUsd, `Exact value ${fake.volume24hUsd} USD.`],
      ["Supply value", fake.marketCapUsd, `Exact value ${fake.marketCapUsd} USD.`],
    ] as const) {
      const cell = metric(label);
      await expect(cell).toHaveCount(1);
      checkDisplayed(await cell.locator(":scope > span").first().innerText(), expected);
      const title = await cell.getAttribute("title");
      assert(title !== null);
      assert(title.includes(exact));
      assert(title.includes("Reported by Clanker."));
      assert(title.includes("Measurement time unknown."));
      assert(!title.includes(`Block ${head!.number}.`), "Provider observations must not claim the fork read block");
    }
    await expect(metric("24h")).toContainText("coverage unknown");
    await expect(metric("Volume 24h")).toContainText("coverage unknown");
    await expect(metric("Supply value")).toHaveAttribute("title", /supply measure is not verified.*not circulating market capitalization/);
    const delivered = observed.rows.get(token.toLowerCase());
    assert(delivered, "The current API must deliver the searched candidate");
    assert.equal(delivered.classification, "token");
    assert.equal(delivered.capabilities.status, "unverified");
    assert.equal(delivered.execution.kind, "fork");
    if (delivered.execution.kind === "fork") assert.equal(delivered.execution.chainId, manifest.chainId);
    for (const [index, window] of (["1h", "4h", "12h", "24h"] as const).entries()) {
      const observation: AssetRow["returns"]["1h"] = delivered.returns[window];
      assert(observation.status === "available" || observation.status === "stale");
      assert.equal(observation.value.amount, String(fake.changes[index]));
      assert.equal(observation.value.coverage, "unknown");
      assert.equal(observation.context.block.kind, "none");
      assert.equal(observation.context.derivation.kind, "reported");
    }
    result.reportedObservation = delivered;
    assert.deepEqual(invalidRequests, []);

    assert.equal((await rpc.getBlock(snapshotBlock))!.hash, head!.hash);
    await picker.screenshot({ path: path.join(dir, "address-search.png") });
  },
);
