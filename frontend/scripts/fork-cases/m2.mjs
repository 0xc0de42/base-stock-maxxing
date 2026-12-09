import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import { AbiCoder, Contract, Interface, ZeroAddress, keccak256 } from "ethers";
import { forkCase } from "./fixture.mjs";
import pricing from "../../test/fixtures/clanker-v3-pricing-fork.json" with { type: "json" };

const { token, key } = pricing.v4;
const factory = "0xE85A59c628F7d27878ACeB4bf3b35733630083a9";
const bridgeFactory = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const logo = "https://clankerworld.mypinata.cloud/ipfs/bafkreid33lrlhmaav2n2osqexow525o6s3j5eqh4lwr5xhqvcxep2gd7cy";
const logoSHA256 = "7bdae2b3b000ae9ba74a04bbaddd75de96d3d240fc5da3db9e1515c8fd187f16";
const fake = { priceUsd: 876543.21, marketCapUsd: 7654321000000, volume24hUsd: 654321000000,
  liquidityUsd: 543210000, changes: [411, 422, 433, 444] };
const coder = AbiCoder.defaultAbiCoder();
const poolId = keccak256(coder.encode(["address", "address", "uint24", "int24", "address"],
  [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
const stateSlot = keccak256(coder.encode(["bytes32", "uint256"], [poolId, 6n]));
const swap = new Interface(["event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)"]);
const erc20 = ["function decimals() view returns(uint8)", "function totalSupply() view returns(uint256)",
  "function symbol() view returns(string)", "function name() view returns(string)"];

async function reference(rpc, manifest, head) {
  const at = { blockTag: head.number };
  const quote = new Contract(manifest.settlementToken, erc20, rpc);
  const shares = new Contract(token, erc20, rpc);
  const registry = new Contract(factory, ["function deploymentInfoForToken(address) view returns(address token,address hook,address locker)"], rpc);
  const v3 = new Contract(bridgeFactory, ["function getPool(address,address,uint24) view returns(address)"], rpc);
  const fusion = new Contract(manifest.contracts.factory, ["function vaultOf(address) view returns(address)"], rpc);
  const [registration, vault, name, symbol, decimals, quoteDecimals, supply, bridgeAddress] = await Promise.all([
    registry.deploymentInfoForToken(token, at), fusion.vaultOf(token, at), shares.name(at), shares.symbol(at),
    shares.decimals(at), quote.decimals(at), shares.totalSupply(at), v3.getPool(key.currency1, quote.target, 500, at),
  ]);
  assert.equal(vault, ZeroAddress);
  assert.equal(registration.token, token);
  assert.equal(registration.hook, key.hooks);
  const locker = new Contract(registration.locker, [
    "function tokenRewards(address) view returns(tuple(address token,tuple(address,address,uint24,int24,address) poolKey,uint256 positionId,uint256 numPositions,uint16[],address[],address[]))",
  ], rpc);
  const registered = await locker.tokenRewards(token, at);
  assert.equal(registered.token, token);
  assert.deepEqual([...registered.poolKey], [key.currency0, key.currency1, BigInt(key.fee), BigInt(key.tickSpacing), key.hooks]);
  const bridge = new Contract(bridgeAddress, ["function token0() view returns(address)", "function token1() view returns(address)",
    "function slot0() view returns(uint160,int24,uint16,uint16,uint16,uint8,bool)", "function liquidity() view returns(uint128)"], rpc);
  assert.equal(await bridge.token0(at), key.currency1);
  assert.equal(await bridge.token1(at), quote.target);
  assert.equal(key.currency0, token);
  const manager = manifest.native.poolManager;
  async function readSpot(block) {
    const [state, liquidity, bridgeSlot, bridgeLiquidity] = await Promise.all([
      rpc.getStorage(manager, stateSlot, block), rpc.getStorage(manager, BigInt(stateSlot) + 3n, block),
      bridge.slot0({ blockTag: block }), bridge.liquidity({ blockTag: block }),
    ]);
    const sqrt = BigInt(state) & ((1n << 160n) - 1n);
    assert(sqrt && BigInt(liquidity) && bridgeSlot[0] && bridgeLiquidity, "Both pricing pools must have an active price");
    const rawRatio = Number((sqrt * bridgeSlot[0]) ** 2n) / Number(1n << 384n);
    return { block, candidateSqrtPriceX96: sqrt, bridgeSqrtPriceX96: bridgeSlot[0], price: rawRatio * 10 ** Number(decimals - quoteDecimals) };
  }
  const current = await readSpot(head.number);
  const deployment = await rpc.getBlock(manifest.deploymentBlock);
  const history = [], historicalPrices = new Map();
  for (const hours of [1, 4, 12, 24]) {
    const cutoff = head.timestamp - 3600 * hours;
    let low = deployment.number, high = head.number;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if ((await rpc.getBlock(mid)).timestamp <= cutoff) low = mid;
      else high = mid;
    }
    if (!historicalPrices.has(low)) {
      const previous = await readSpot(low).catch(error => {
        if (error.code !== "UNKNOWN_ERROR" && error.code !== "CALL_EXCEPTION") throw error;
        return { block: low, error: error.info?.error?.message ?? error.error?.message ?? error.message };
      });
      historicalPrices.set(low, previous);
    }
    const previous = historicalPrices.get(low);
    history.push({ hours, cutoff, previous, fullWindow: deployment.timestamp <= cutoff,
      change: previous.price === undefined ? null : (current.price / previous.price - 1) * 100 });
  }
  const last = history.at(-1);
  const first = last.fullWindow ? last.previous.block + 1 : deployment.number;
  let turnover = 0n;
  const swaps = [];
  for (let from = first; from <= head.number; from += 2000) {
    const logs = await rpc.getLogs({ address: manager, topics: [swap.getEvent("Swap").topicHash, poolId],
      fromBlock: from, toBlock: Math.min(from + 1999, head.number) });
    for (const log of logs) {
      const amount = swap.parseLog(log).args.amount0;
      turnover += amount < 0n ? -amount : amount;
      swaps.push({ hash: log.transactionHash, block: log.blockNumber, index: log.index, signedAmount: amount });
    }
  }
  return { token, name, symbol, decimals, quoteDecimals, vault, manager, poolId, bridgeAddress, hash: head.hash, timestamp: head.timestamp,
    current, history, supply, supplyValue: Number(supply) / 10 ** Number(decimals) * current.price, firstBlock: first, swaps, turnover,
    volume: Number(turnover) / 10 ** Number(decimals) * current.price };
}

function checkDisplayed(text, expected) {
  if (expected == null) return assert.equal(text, "—");
  const match = /^([+−-]?[\d,]+(?:\.\d+)?)([KMB]?)(?: USDC|%)?$/.exec(text);
  assert(match, `Unexpected formatted market number: ${text}`);
  const scale = { "": 1, K: 1e3, M: 1e6, B: 1e9 }[match[2]];
  const number = Number(match[1].replaceAll(",", "").replace("−", "-")) * scale;
  const precision = match[1].split(".")[1]?.length ?? 0;
  assert(Math.abs(number - expected) <= 0.500001 * scale / 10 ** precision, `${text} differs from ${expected}`);
  if (expected > 0) assert(number > 0, "Available positive metric rendered as zero");
}

await forkCase("M2", "Display a Clanker catalog candidate with its real metadata and deliberately false market numbers, then search by its full address.",
  "Discover and the address search retain the metadata and display independently verified fork values or unavailable history.",
  async ({ origin, dir, rpc, manifest, result, page }) => {
    const head = await rpc.getBlock("latest");
    const chain = await reference(rpc, manifest, head);
    result.reference = chain;
    // The content-addressed original can also be supplied locally for an offline run.
    let imageBytes;
    if (process.env.M2_LOGO_FILE) imageBytes = await readFile(process.env.M2_LOGO_FILE);
    else {
      const response = await fetch(logo, { signal: AbortSignal.timeout(15000) });
      assert(response.ok, "The pinned Clanker logo must be available");
      imageBytes = Buffer.from(await response.arrayBuffer());
    }
    assert.equal(createHash("sha256").update(imageBytes).digest("hex"), logoSHA256);
    const asset = { token, name: chain.name, symbol: chain.symbol, version: "v4", factory, imageURL: logo, pair: "WETH",
      creator: "0xB20E7D9b4DA77c498639879575693137099f2b9c", createdAt: "2026-11-30T17:26:42.000Z",
      txHash: "0x9af58048dd22c78729f766fa1b26119ade00637ef7cf7f887fd0c0612e63983f", marketUpdatedAt: Date.now(), ...fake };
    result.catalog = asset;
    result.queries = [];
    const tab = await page();
    await tab.setViewportSize({ width: 1440, height: 1000 });
    await tab.route(logo, route => route.fulfill({ body: imageBytes, contentType: "image/webp" }));
    await tab.route("**/api/assets?**", route => {
      const q = new URL(route.request().url()).searchParams.get("q") ?? "";
      result.queries.push(q);
      return route.fulfill({ json: { assets: !q || q.toLowerCase() === token.toLowerCase() ? [asset] : [], nextCursor: null, incomplete: false } });
    });
    await tab.goto(origin.href, { waitUntil: "domcontentloaded" });
    const table = tab.locator("#markets");
    const row = table.getByText(chain.symbol, { exact: true }).locator("xpath=ancestor::li");
    await expect(row).toHaveAttribute("data-market-block", String(head.number), { timeout: 60000 });
    const logoLoaded = async element => {
      const img = element.locator("img");
      await expect(img).toHaveAttribute("src", logo);
      await expect.poll(() => img.evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
    };
    await logoLoaded(row);
    await expect(row.getByText(chain.name, { exact: true })).toBeVisible();
    await expect(row.getByTitle("Clanker V4")).toBeVisible();
    const headings = await table.getByRole("button", { name: "Price", exact: true }).locator("..").locator(":scope > *").allTextContents();
    const values = await row.evaluate(li => Array.from(li.children).filter(el => el.tagName === "SPAN" && el.getClientRects().length).map(el => el.innerText.trim()));
    assert.equal(headings.length, values.length);
    result.marketRow = Object.fromEntries(headings.map((heading, i) => [heading, values[i]]));
    const last = chain.history.at(-1);
    const expected = { Price: chain.current.price, Change: last.change, "Supply value": chain.supplyValue,
      Volume: chain.volume, Vault: null, "Vault 7d": null, Holders: null };
    for (const [key, value] of Object.entries(expected)) checkDisplayed(result.marketRow[key], value);
    await row.screenshot({ path: path.join(dir, "market.png") });

    await tab.getByRole("button", { name: "Launch a market", exact: true }).first().click();
    await tab.getByRole("button", { name: "02 Vault", exact: true }).click();
    const picker = tab.locator("#launch-assets");
    await picker.getByRole("button", { name: "Clanckr", exact: true }).click();
    await picker.locator("input").first().fill(token);
    await expect.poll(() => result.queries.includes(token)).toBe(true);
    const found = picker.locator("tbody tr");
    await expect(found).toHaveCount(1);
    await expect(found.getByTitle(token, { exact: true })).toBeVisible();
    await expect(found.getByText(chain.symbol, { exact: true })).toBeVisible();
    await expect(found.getByTitle(chain.name, { exact: true })).toBeVisible();
    await logoLoaded(found);
    await expect(found.locator("td").last()).toContainText("USDC", { timeout: 60000 });
    const snapshotBlock = await found.evaluate(el => Number(el.closest("[data-live-block]").dataset.liveBlock));
    assert.equal(snapshotBlock, head.number);
    const headers = await picker.locator("th").allTextContents(), cells = await found.locator("td").allInnerTexts();
    assert.equal(headers.length, cells.length);
    result.addressSearch = { block: snapshotBlock, query: token, logoSHA256,
      values: Object.fromEntries(headers.map((heading, i) => [heading, cells[i].trim()])) };
    for (const point of chain.history) checkDisplayed(result.addressSearch.values[point.hours + "h"], point.fullWindow ? point.change : null);
    checkDisplayed(result.addressSearch.values["Pool volume (≤24h)"], chain.volume);
    checkDisplayed(result.addressSearch.values["Supply value"], chain.supplyValue);
    checkDisplayed(result.addressSearch.values.Liquidity, null);
    assert.equal((await rpc.getBlock(snapshotBlock)).hash, head.hash);
    await picker.screenshot({ path: path.join(dir, "address-search.png") });
  });
