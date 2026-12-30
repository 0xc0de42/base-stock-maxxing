import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { AbiCoder, JsonRpcProvider, ZeroHash, getAddress, keccak256 } from "ethers";
import { routeCheckSchema, routeRequestSchema, routeStatusSchema } from "@fusion/catalog-contracts";
import { ROUTE_TUPLE } from "../../packages/fusion-read/src/indexAbi.js";
import { prunedRegistration, save } from "../helpers/preset-evidence.mts";
import { addressValue } from "../helpers/assert-values.cts";
import { capture, stocks } from "../helpers/launch-pair.mts";
import { pendingExit } from "../helpers/preset-exit.mts";
import { endpoint, origin, presetFork, type PresetFork } from "../helpers/preset-fork.mts";
import { verifySettlement } from "../helpers/preset-accounting.mts";
import { cap } from "../helpers/preset-inputs.mts";
import { exclusive } from "../helpers/preset-journal.mts";
import { button, reviewLaunch, reviewTrade } from "../helpers/preset-review.mts";
import { creation, wallet } from "../helpers/preset-wallet.mts";

// Without a specific in-window launch fixture this exercises the stock picker.
const [mode = "inspect", fixture] = process.argv.slice(2);
assert(process.argv.length <= 4 && ["inspect", "register", "review", "trade", "exit"].includes(mode));
assert(mode !== "register" || fixture !== undefined, "Select an in-window Clanker fixture for registration");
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
    const [response] = await Promise.all([
      page.waitForResponse(new URL("/api/v1/assets/route-register", origin).href), pick.click(),
    ]);
    const status = routeStatusSchema.parse(await response.json());
    save(directory + "/route-response.json", status);
    if (status.status !== "ready") assert.fail(status.status === "registration_required" ? "REGISTRATION_REQUIRED" : status.reason);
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
  const { factory: registry, executor } = manifest.contracts;
  if (mode === "register") assert.equal(digest, ZeroHash, "ALREADY_REGISTERED");
  if (tab === "Clanker" && ["trade", "review", "exit"].includes(mode)) assert(digest && digest !== ZeroHash, "REGISTER_FIRST");
  const creator = await wallet(browser, fork, directory, "creator", stage);
  const { page } = creator;
  monitor(page);
  let requests = 0;
  await page.route("**/api/v1/assets/route-check", route => {
    const parsed = routeCheckSchema.safeParse(route.request().postDataJSON());
    return parsed.success ? route.continue() : route.abort("blockedbyclient");
  });
  await page.route("**/api/v1/assets/route-register", async route => {
    const parsed = routeRequestSchema.safeParse(route.request().postDataJSON());
    if (mode !== "register" || !parsed.success || getAddress(parsed.data.token) !== token ||
      getAddress(parsed.data.factory) !== registry || getAddress(parsed.data.executor) !== executor || requests++ !== 0)
      return route.abort("blockedbyclient");
    await fork.head();
    save(directory + "/route-request.json", parsed.data);
    await route.continue();
  });
  stage("markets");
  page.setDefaultTimeout(90_000);
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  await page.locator("[data-live-block]").waitFor();
  if (mode === "inspect" || mode === "register") {
    stage("discovery");
    await browse(page);
    creator.healthy();
    if (mode === "register") assert.equal(requests, 1);
    if (tab === "Clanker" && (mode === "register" || digest !== ZeroHash)) await registration(fork);
    return;
  }
  if (tab === "Clanker") await registration(fork);
  const claim = root + "/" + identity.deployment.hash + "-" + asset + ".json";
  async function launchPortfolio() {
    if (mode === "exit") {
      const pending = await pendingExit(fork, claim, token);
      exclusive(claim + ".exit", { directory });
      return pending;
    }
    const { review } = await reviewLaunch(page, directory, identity, "control", stage, "inline");
    creator.healthy();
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
  const buyer = await wallet(browser, fork, directory, "buyer", stage);
  monitor(buyer.page);
  buyer.page.setDefaultTimeout(90_000);
  const url = new URL("/portfolio/" + address, origin);
  url.searchParams.set("chainId", "31337");
  url.searchParams.set("factory", registry.toLowerCase());
  await buyer.page.goto(url.href, { waitUntil: "domcontentloaded" });
  let amount = portfolio.amount;
  for (const side of ["buy", "sell"] as const) {
    if (mode === "exit" && side === "buy") continue;
    stage(side + "-review");
    const terms = await reviewTrade(buyer.page, directory, identity.assets, symbol, side, amount, true);
    const mined = await buyer.sign(terms, address);
    const settlement = await verifySettlement(fork, mined, terms, address);
    save(directory + "/" + side + "-settlement.json", settlement);
    amount = settlement.direct.after.shares;
    if (side === "sell") assert.equal(settlement.direct.after.supply, seed);
    buyer.healthy();
  }
  assert.equal(amount, 0n);
  if (tab === "Clanker") await registration(fork);
}

const rpc = new JsonRpcProvider(endpoint, undefined, { cacheTimeout: -1, pollingInterval: 250 });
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
