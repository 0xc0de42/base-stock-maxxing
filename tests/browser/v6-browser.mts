/**
 * DISPOSABLE_VAULT_FORK=1 LOCAL_BASE_RPC_URL=http://127.0.0.1:18546 \
 * FUSION_BASE_FORK_FILE=test-results/v6-browser/base-pin.json \
 * node --import ./scripts/register.mjs tests/browser/v6-browser.mts [--review-only]
 *
 * --review-only visits both L4 quotes in fresh contexts without uploading
 * metadata or enabling wallet sends. A funded rerun only inspects receipts.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { JsonRpcProvider, keccak256 } from "ethers";
import { save } from "../../scripts/contracts/strategy-journal.mts";
import { addressValue, recordValue } from "../helpers/assert-values.cts";
import { capture, checkMarkets, marketRow, type Launched } from "../helpers/launch-pair.mts";
import { verifySettlement, verifyUnchanged } from "../helpers/v6-accounting.mts";
import { cap, endpoint, environment, freshWallets, origin, preflight, root, type Fork } from "../helpers/v6-fork.mts";
import { exclusive, inspectExisting, launchesFile } from "../helpers/v6-journal.mts";
import { button, detail, reviewLaunch, reviewTrade, type Stage } from "../helpers/v6-review.mts";
import { creation, wallet } from "../helpers/v6-wallet.mts";

const started = Date.now();
const stages: { name: string; elapsedMs: number }[] = [];
const stage: Stage = name => {
  const elapsedMs = Date.now() - started;
  stages.push({ name, elapsedMs });
  console.log("V6 browser", name, elapsedMs + "ms");
};

// Wait for a cold Next server, but never infer a matching chain from HTTP readiness.
async function ready() {
  const until = Date.now() + 120_000;
  do {
    try {
      const config = await fetch(new URL("/api/config", origin), { redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (config.ok && recordValue(await config.json()).configured === true) return;
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof DOMException)) throw error;
    }
    await delay(1000);
  } while (Date.now() < until);
  assert.fail("APP_NOT_READY");
}

async function markets(page: Page, leaf: string) {
  page.setDefaultTimeout(90_000);
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  await page.locator("[data-live-block]").waitFor();
  await checkMarkets(page, []);
  await expect(marketRow(page, leaf)).toBeVisible({ timeout: 60_000 });
}

async function inspectReviews(browser: Browser, fork: Fork, directory: string) {
  const reviews = [];
  for (const kind of ["parent", "control"] as const) {
    const creator = await wallet(browser, fork, directory, "creator", stage);
    const { page } = creator;
    await page.route("**/api/identity", route => route.abort("blockedbyclient"));
    await markets(page, fork.identity.fixture.leaf);
    const { review } = await reviewLaunch(page, directory, fork.identity, kind, stage, "review");
    const launch = button(page, "Launch portfolio");
    await expect(launch).toBeVisible();
    const signingEnabled = await launch.isEnabled();
    creator.healthy();
    reviews.push({ review, signingEnabled });
    console.log("V6 review", kind, signingEnabled ? "signing enabled" : "signing disabled");
    await page.close();
  }
  const head = await fork.head();
  assert.deepEqual(head, fork.identity.start, "The fork changed during read-only review");
  return { reviews, head, metadataUpload: "skipped for read-only review" };
}

async function funded(browser: Browser, fork: Fork, directory: string) {
  const { identity, rpc, factory } = fork;
  const { creator, fixture, manifest } = identity;
  const registry = manifest.contracts.factory;
  const signer = await wallet(browser, fork, directory, "creator", stage);
  const { page } = signer;
  const launches: Launched[] = [];
  stage("H0-before");
  await markets(page, fixture.leaf);
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await capture(page, directory, "H0-before");

  async function launch(kind: "parent" | "control") {
    const { review, image } = await reviewLaunch(page, directory, identity, kind, stage, "funded");
    assert(image);
    const mined = await signer.sign(review, registry, image);
    const { uri, salt } = creation(mined.tx.data, review);
    const address = addressValue(await factory.predictVault(creator, salt, { blockTag: mined.receipt.blockNumber }));
    assert(address !== fixture.leaf && !launches.some(item => item.address === address));
    stage(kind + "-accounting");
    const settlement = await verifySettlement(fork, mined, review, address);
    save(directory + "/" + kind + "-settlement.json", { salt, uri, ...settlement });
    const item = { address, symbol: review.symbol, shares: review.shares, uri, image };
    launches.push(item);
    stage(kind + "-detail");
    await detail(page, item, registry);
    await capture(page, directory, kind + "-detail");
    stage(kind + "-H0");
    await button(page, "Markets").click();
    const rows = await checkMarkets(page, launches);
    save(directory + "/" + kind + "-H0.json", rows);
    await capture(page, directory, kind + "-H0");
    signer.healthy();
    return { item, salt, settlement };
  }

  const parent = await launch("parent");
  const control = await launch("control");
  assert.notEqual(parent.salt, control.salt);
  assert.notEqual(parent.settlement.direct.allocator, control.settlement.direct.allocator);
  assert.notEqual(parent.settlement.direct.escrow, control.settlement.direct.escrow);
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart);
  const pair = { creator, parent: parent.item.address, control: control.item.address,
    parentTx: parent.settlement.hash, controlTx: control.settlement.hash };
  const created = await rpc.getLogs({ address: registry, fromBlock: identity.start.number + 1,
    topics: factory.interface.encodeFilterTopics("PortfolioCreated", [creator]) });
  assert.deepEqual(created.map(log => log.transactionHash), [pair.parentTx, pair.controlTx]);

  stage("H0-reload");
  await page.reload({ waitUntil: "domcontentloaded" });
  await checkMarkets(page, launches);
  await capture(page, directory, "H0-reload");
  for (const item of launches) {
    stage(item === parent.item ? "parent-reload" : "control-reload");
    await marketRow(page, item.address).locator("button").first().click();
    await detail(page, item, registry);
    await page.reload({ waitUntil: "domcontentloaded" });
    await detail(page, item, registry);
    await capture(page, directory, item.symbol + "-reload");
    await button(page, "Markets").click();
    await checkMarkets(page, launches);
  }
  signer.healthy();
  await page.close();
  // Publish only verified launches. A trade failure must leave this pair
  // available for inspection and may never cause a second launch.
  exclusive(launchesFile, pair);
  save(directory + "/launches.json", pair);

  stage("buyer-detail");
  const buyer = await wallet(browser, fork, directory, "buyer", stage);
  buyer.page.setDefaultTimeout(90_000);
  const url = new URL("/portfolio/" + pair.parent, origin);
  url.searchParams.set("chainId", "31337");
  url.searchParams.set("factory", registry.toLowerCase());
  await buyer.page.goto(url.href, { waitUntil: "domcontentloaded" });
  const holding = async (shares: bigint) => detail(buyer.page, { ...parent.item, shares }, registry);
  await holding(0n);
  async function trade(side: "buy" | "sell", amount: bigint) {
    stage(side + "-review");
    const review = await reviewTrade(buyer.page, directory, identity.assets, parent.item.symbol, side, amount);
    const mined = await buyer.sign(review, pair.parent);
    stage(side + "-accounting");
    const settlement = await verifySettlement(fork, mined, review, pair.parent);
    save(directory + "/" + side + "-settlement.json", settlement);
    await holding(settlement.direct.after.shares);
    await capture(buyer.page, directory, side + "-detail");
    buyer.healthy();
    return settlement;
  }
  const buy = await trade("buy", cap);
  const bought = buy.direct.after.shares;
  assert.equal(bought, buy.direct.shares);
  assert(bought > 1n);
  const sale = await trade("sell", bought / 2n);
  assert.equal(sale.direct.after.shares, bought - bought / 2n);
  await buyer.page.reload({ waitUntil: "domcontentloaded" });
  await holding(sale.direct.after.shares);
  buyer.healthy();
  stage("isolation");
  const head = await fork.head();
  await verifyUnchanged(fork, control.settlement, head.number);
  for (const { block, blockHash } of [parent.settlement, control.settlement, buy, sale])
    assert.equal((await rpc.getBlock(block))?.hash, blockHash);
  assert.deepEqual(await fork.head(), head);
  writeFileSync(directory + "/demo.md", [
    "# V6 funded browser demo", "",
    `Open [Markets](${origin.href}) as signer 0. Compare the mixed portfolio ${parent.item.symbol} with the independent control ${control.item.symbol}.`,
    `Open [the parent](${url.href}) and match the three holdings with parent-settlement.json and the five allocations in parent-L4-1440.png.`,
    "Switch to signer 1 to inspect the remaining shares after buying and selling half. Compare buy-settlement.json and sell-settlement.json.",
    "Use the separate operator tool with the same launches.json for threshold trades and venue operations. Remote settlement and LP balances are unverified.",
  ].join("\n\n") + "\n");
  return { launches: pair, buy: buy.hash, sale: sale.hash, head, remainingShares: sale.direct.after.shares,
    idle: sale.direct.after.idle, thresholds: identity.thresholds, operatorActions: "separate" };
}

function provenance(directory: string) {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--",
    "tests/helpers/v6*.mts", "tests/browser/v6*.mts", "tests/helpers/launch-pair.mts",
    "packages/fusion-read/src/*.ts", "frontend/src/fusion/index/*.ts", "frontend/src/fusion/index/*.tsx",
    "frontend/src/fusion/live/strategy*.ts", "contracts/contracts/vault/*.sol", "contracts/contracts/test/LocalStrategyVaultPreview.sol",
  ], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  const hashes = Object.fromEntries(files.map(file => [file, keccak256(readFileSync(file))]));
  copyFileSync("contracts/dist/manifest.json", directory + "/compiler-manifest.json");
  return { revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), hashes };
}

// Never persist provider errors, page text, private URLs or environment values.
function diagnostic(error: unknown) {
  const source = error instanceof Error ? error.stack?.match(/v6-[a-z-]+\.mts:\d+:\d+/)?.[0] : undefined;
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]{2,49}$/.test(error.message) ? error.message
    : error instanceof assert.AssertionError ? "ASSERTION_FAILED" : "V6_CHECK_FAILED";
  return { code, source };
}

async function main() {
  const args = process.argv.slice(2);
  assert(args.length === 0 || (args.length === 1 && args[0] === "--review-only"), "INVALID_ARGUMENTS");
  const mode = args.length ? "review" : "funded";
  const pin = environment(process.env);
  if (pin.kind === "error") assert.fail(pin.error);
  console.log("V6 Base pin", pin.value.blockNumber, pin.value.blockHash);
  stage("app-readiness");
  await ready();
  const rpc = new JsonRpcProvider(endpoint, undefined, { cacheTimeout: -1, pollingInterval: 250 });
  const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1 });
  let browser: Browser | undefined;
  let directory: string | undefined;
  try {
    stage("preflight");
    const fork = await preflight(rpc, app, pin.value);
    const base = root + "/" + fork.identity.instance;
    mkdirSync(base, { recursive: true });
    if (mode === "funded") {
      stage("check-existing");
      if (await inspectExisting(fork, base + "/browser")) return;
      await freshWallets(fork);
    }
    directory = mode === "review" ? mkdtempSync(base + "/review-") : base + "/browser";
    mkdirSync(directory, { recursive: true });
    console.log("V6 evidence", directory);
    save(directory + "/environment.json", { ...fork.identity, ...provenance(directory), mode });
    stage("chromium");
    browser = await chromium.launch();
    const result = mode === "review" ? await inspectReviews(browser, fork, directory) : await funded(browser, fork, directory);
    stage("complete");
    save(directory + "/result.json", { mode, status: "passed", stages, ...result });
  } catch (error) {
    if (directory) {
      save(directory + "/result.json", { mode, status: "failed", stages, ...diagnostic(error) });
      const page = browser?.contexts().flatMap(context => context.pages()).at(-1);
      if (page && !page.isClosed() && page.url().startsWith(origin.href)) {
        await page.screenshot({ path: directory + "/failure.png", fullPage: true, mask: [page.getByRole("alert")] })
          .catch(() => console.error("V6 failure screenshot unavailable"));
      }
    }
    throw error;
  } finally {
    await browser?.close();
    rpc.destroy();
    app.destroy();
  }
}

try { await main(); }
catch (error) {
  console.error("V6 browser stopped", stages.at(-1)?.name ?? "environment", diagnostic(error));
  process.exitCode = 1;
}
