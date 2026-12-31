import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { AbiCoder, JsonRpcProvider, ZeroAddress, ZeroHash, getAddress, keccak256 } from "ethers";

import { ROUTE_TUPLE } from "../../packages/fusion-read/src/indexAbi.js";
import { prunedRegistration, save } from "../helpers/preset-evidence.mts";
import { addressValue } from "../helpers/assert-values.cts";
import { capture, stocks } from "../helpers/launch-pair.mts";
import { pendingExit } from "../helpers/preset-exit.mts";
import { walletReader, origin, presetFork, type PresetFork } from "../helpers/preset-fork.mts";
import { verifySettlement } from "../helpers/preset-accounting.mts";
import { cap } from "../helpers/preset-inputs.mts";
import { exclusive } from "../helpers/preset-journal.mts";
import { button, reviewLaunch, reviewTrade } from "../helpers/preset-review.mts";
import { creation, wallet } from "../helpers/preset-wallet.mts";

// Without a specific in-window launch fixture this exercises the stock picker.
const [mode = "inspect", fixture] = process.argv.slice(2);
assert(process.argv.length <= 4 && ["inspect", "register", "review", "trade", "mixed", "exit"].includes(mode));
assert((mode !== "mixed" && mode !== "register") || fixture !== undefined, "Select a ready Clanker fixture");
const tab = fixture === undefined ? "Stocks" : "Clanker";
const token = getAddress(fixture ?? stocks[0].token);
const asset = fixture === undefined ? "stock" : token.toLowerCase();
const root = "test-results/preset-browser";
mkdirSync(root, { recursive: true });
const directory = mkdtempSync(root + "/" + asset + "-" + mode + "-");
console.log("Evidence", directory);
const stages: { name: string; time: number }[] = [];
function stage(name: string) {
  stages.push({ name, time: Date.now() });
  save(directory + "/stages.json", stages);
  console.log(name);
}

async function registration(fork: PresetFork) {
  const { rpc, executor, identity: { manifest, verifier, digest: before } } = fork;
  assert(before, "Missing initial route digest");
  const head = await fork.head();
  const logs = await rpc.getLogs({ address: manifest.contracts.executor, fromBlock: manifest.deploymentBlock,
    toBlock: head.number, topics: executor.interface.encodeFilterTopics("RouteRegistered", [token]) });
  assert.equal(logs.length, 1);
  const [log] = logs;
  const receipt = await rpc.getTransactionReceipt(log.transactionHash);
  const tx = await rpc.getTransaction(log.transactionHash);
  assert(receipt && tx);
  save(directory + "/registration.json", { before, receipt: receipt.toJSON(), transaction: tx.toJSON() });
  assert.equal(receipt.from, verifier);
  assert.equal(receipt.to, manifest.contracts.executor);
  assert.equal(receipt.status, 1);
  assert.equal(receipt.blockHash, (await rpc.getBlock(log.blockNumber))?.hash);
  const event = executor.interface.decodeEventLog("RouteRegistered", log.data, log.topics);
  const [target, issuer, route] = executor.interface.decodeFunctionData("registerRoute", tx.data);
  assert.equal(target, token);
  if (mode === "mixed") {
    const pair = route.v4.at(-1);
    assert.equal(pair?.currency0, ZeroAddress);
    assert.equal(pair?.currency1, token);
  }
  assert.equal(issuer, event.issuer);
  const digest = keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [route]));
  assert.equal(event.digest, digest);
  const emitted = receipt.logs.find(item => item.index === log.index);
  assert(emitted && emitted.address === manifest.contracts.executor && emitted.data === log.data);
  assert.deepEqual(emitted.topics, log.topics);
  let historicalState = "verified";
  try {
    assert.equal(await executor.routeDigest(token, { blockTag: log.blockNumber }), digest);
  } catch (error) {
    if (before === ZeroHash || !prunedRegistration(error, log.blockNumber, fork.identity.start.number, head.number)) throw error;
    // Pre-existing immutable routes still need the receipt, calldata, opening digest and current digest.
    historicalState = "pruned";
  }
  assert.equal(await executor.routeDigest(token, { blockTag: head.number }), digest);
  if (before === ZeroHash) assert(log.blockNumber > fork.identity.start.number);
  else assert.equal(digest, before);
  save(directory + "/route.json", { token, issuer, digest, before, route, historicalState, transaction: tx.hash });
}

async function browse(page: Page) {
  await button(page, "Launch a market").click();
  await page.locator("#fusion-create-name").fill("Route check");
  await page.locator("#fusion-create-symbol").fill("CHECK");
  await button(page, "02 Basket").click();
  const picker = page.locator("#launch-assets");
  await picker.getByRole("button", { name: tab, exact: true }).click();
  await picker.locator("input").first().fill(token);
  const pick = picker.locator(`[data-row-key="${token}" i]`);
  await pick.waitFor();
  await capture(page, directory, "discovery");
  if (mode === "register") {
    await pick.click();
    await expect(pick).toHaveAttribute("aria-selected", "true", { timeout: 90_000 });
    await expect(page.getByLabel("Selected asset funding routes")).toContainText(": Ready", { timeout: 90_000 });
    await capture(page, directory, "registered");
  }
}

const failures: { stage?: string; path: string; status: number }[] = [];

async function run(browser: Browser, fork: PresetFork) {
  function monitor(page: Page) {
    page.on("response", response => {
      const url = new URL(response.url());
      if (url.origin === origin.origin && url.pathname.startsWith("/api/") && response.status() >= 400)
        failures.push({ stage: stages.at(-1)?.name, path: url.pathname, status: response.status() });
    });
  }
  const { identity, factory } = fork;
  const { manifest, digest } = identity;
  const { factory: registry } = manifest.contracts;

  if (tab === "Clanker" && ["trade", "review", "mixed", "exit"].includes(mode)) assert(digest && digest !== ZeroHash, "REGISTER_FIRST");
  const creator = await wallet(browser, fork, directory, "creator", stage);
  const { page } = creator;
  monitor(page);
  let requests = 0;
  await page.route("**/api/v1/assets/{route-check,route-register}",route=>{
    requests++;
    return route.abort("blockedbyclient");
  });
  stage("markets");
  page.setDefaultTimeout(90_000);
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  await page.locator("[data-live-block]").waitFor();
  if (mode === "inspect" || mode === "register") {
    stage("discovery");
    await browse(page);
    creator.healthy();
    assert.equal(requests, 0);
    if (tab === "Clanker" && (mode === "register" || digest !== ZeroHash)) await registration(fork);
    return;
  }
  if (tab === "Clanker") await registration(fork);
  if (mode === "mixed") {
    const [launch] = identity.assets;
    launch.tab = "Trending";
    const [stock] = stocks;
    identity.assets.push({ token: getAddress(stock.token), symbol: stock.symbol, tab: stock.tab, decimals: 8 });
  }
  const claim = root + "/" + identity.deployment.hash + "-" + asset + (mode === "mixed" ? "-mixed" : "") + ".json";
  async function launchPortfolio() {
    if (mode === "exit") {
      const pending = await pendingExit(fork, claim, token);
      exclusive(claim + ".exit", { directory });
      return pending;
    }
    const { review } = await reviewLaunch(page, directory, identity, "control", stage, mode === "mixed" ? "mixed" : "inline");
    creator.healthy();
    assert.equal(requests, 0);
    if (mode === "review") return;
    // Scope to the deployed chain, since Anvil instance IDs rotate on resume.
    exclusive(claim, { directory });
    const launch = await creator.sign(review, registry);
    const { salt } = creation(launch.tx.data, review);
    const address = addressValue(await factory.predictVault(identity.creator, salt));
    const seed = await verifySettlement(fork, launch, review, address);
    save(directory + "/launch-settlement.json", seed);

    return { address, seed: seed.direct.after.supply, symbol: review.symbol, amount: cap };
  }
  const portfolio = await launchPortfolio();
  if (!portfolio) return;
  const { address, seed, symbol } = portfolio;
  await page.close();
  const url = new URL("/portfolio/" + address, origin);
  url.searchParams.set("chainId", "31337");
  url.searchParams.set("factory", registry.toLowerCase());

  let amount = portfolio.amount;
  const steps = mode === "mixed" ? ["buy", "half", "sell"] as const : ["buy", "sell"] as const;
  for (const step of steps) {
    const side = step === "buy" ? "buy" : "sell";
    const folder = step === "half" ? directory + "/partial" : directory;
    if (step === "half") mkdirSync(folder);
    if (mode === "exit" && side === "buy") continue;
    // The accounting audit shares the listener's rolling minute with
    // browser confirmations. Let its reads drain before opening a new quote.
    if (mode === "mixed") await delay(60_000);
    const buyer = await wallet(browser, fork, folder, "buyer", stage);
    monitor(buyer.page);
    buyer.page.setDefaultTimeout(90_000);
    await buyer.page.goto(url.href, { waitUntil: "domcontentloaded" });
    stage(step + "-review");
    const size = step === "half" ? amount / 2n : amount;
    const terms = await reviewTrade(buyer.page, folder, identity.assets, symbol, side, size, true);
    const mined = await buyer.sign(terms, address);
    const settlement = await verifySettlement(fork, mined, terms, address);
    save(folder + "/" + side + "-settlement.json", settlement);
    amount = settlement.direct.after.shares;
    if (step === "half") assert.equal(amount, settlement.direct.before.shares - size);
    if (step === "sell") assert.equal(settlement.direct.after.supply, seed);
    buyer.healthy();
    await buyer.page.close();
  }
  assert.equal(amount, 0n);
  if (tab === "Clanker") await registration(fork);
}

const rpc = walletReader();
const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1 });
let browser: Browser | undefined;
try {
  stage("preflight");
  const fork = await presetFork(rpc, app, { token, tab });
  save(directory + "/environment.json", { ...fork.identity, mode,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() });
  browser = await chromium.launch();
  await run(browser, fork);
  const end = await fork.head();
  save(directory + "/result.json", { status: "passed", end });
  stage("passed");
} catch (error) {
  const source = error instanceof Error ? error.stack?.match(/[a-z0-9-]+\.mts:\d+:\d+/)?.[0] : undefined;
  const code = error instanceof Error && /^[A-Z_]{2,50}$/.test(error.message) ? error.message
    : error instanceof assert.AssertionError ? "ASSERTION_FAILED" : "BROWSER_CHECK_FAILED";
  const failure = { status: "failed", source, code, stage: stages.at(-1)?.name };
  save(directory + "/result.json", failure);
  console.error(failure);
  process.exitCode = 1;
  const page = browser?.contexts().flatMap(context => context.pages()).at(-1);
  if (page && !page.isClosed()) await page.screenshot({ path: directory + "/failure.png", fullPage: true });
} finally {
  await browser?.close();
  save(directory + "/http-errors.json", failures);
  rpc.destroy();
  app.destroy();
}
