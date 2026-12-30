import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { chromium } from "@playwright/test";
import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { INDEX_ERC20_ABI, FEE_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { save } from "../helpers/preset-evidence.mts";
import { addressValue, bigintValue } from "../helpers/assert-values.cts";
import { stocks } from "../helpers/launch-pair.mts";
import { originalStocks } from "../../scripts/demo/original-stocks.js";
import { endpoint, origin, presetFork } from "../helpers/preset-fork.mts";
import { economics, prices, previousReview, summary } from "../helpers/static-economics.mts";
import { holderBudget, reconnect, recoverReview } from "../helpers/static-recovery.mts";
import { receiptOf } from "../helpers/preset-journal.mts";
import { reviewLaunch, reviewTrade, staticRate, staticWeights } from "../helpers/preset-review.mts";
import { creation, wallet } from "../helpers/preset-wallet.mts";

const [mode = "review", roles = "default"] = process.argv.slice(2);
assert(["review", "trade", "resume"].includes(mode) && (roles === "default" || roles === "acceptance"));
const symbol = roles === "default" ? "BIGTECH" : "BIGCHECK";
const root = "test-results/preset-browser";
mkdirSync(root, { recursive: true });
const attempt = mkdtempSync(root + "/static-" + mode + "-");
console.log("Attempt", attempt);
let directory = attempt;
const stage = (name: string) => {
  console.log(directory, name);
  save(attempt + "/stage.json", { name, directory });
};
const rpc = new JsonRpcProvider(endpoint, undefined, { cacheTimeout: -1, pollingInterval: 250 });
const app = new JsonRpcProvider(new URL("/api/rpc", origin).href, undefined, { cacheTimeout: -1 });
const browser = await chromium.launch();

async function run(roles: "default" | "acceptance") {
  const microsoft = originalStocks.find(row => row.symbol === "MSFTc");
  assert(microsoft);
  const fork = await presetFork(rpc, app, { token: microsoft.address, tab: "Stocks" }, roles);
  const { identity } = fork;
  assert.equal(identity.assets[0].symbol, microsoft.symbol);
  const { token, symbol: stockSymbol, tab } = stocks[0];
  const stock = new Contract(token, INDEX_ERC20_ABI, rpc);
  assert.equal(await stock.symbol(), stockSymbol);
  identity.assets.unshift({ token: getAddress(token), symbol: stockSymbol, tab, decimals: Number(bigintValue(await stock.decimals())) });
  save(attempt + "/environment.json", { ...identity, mode, roles, symbol,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() });
  if (mode !== "review") {
    directory = root + "/static-" + symbol + "-" + identity.deployment.hash;
    if (mode === "trade") mkdirSync(directory);
    else assert(existsSync(directory), "NO_PRIOR_RUN");
  }
  const factory = identity.manifest.contracts.factory;
  const videoDir = attempt;
  const hasIntent = (dir: string, action: string) => existsSync(dir + "/" + action + "-intent.json");
  async function launch() {
    if (hasIntent(directory, "control")) {
      const review = previousReview(directory, "control", symbol);
      assert("name" in review);
      return { review, mined: await receiptOf(fork, directory, "control", true) };
    }
    assert(!hasIntent(directory, "control-approval"), "RECONCILE_APPROVAL_FIRST");
    const creator = await wallet(browser, fork, directory, "creator", stage, { videoDir });
    const { page } = creator;
    await page.route("**/api/v1/assets/route-{check,register}", route => route.abort("blockedbyclient"));
    await page.goto(origin.href, { waitUntil: "domcontentloaded" });
    await page.locator("[data-live-block]").waitFor();
    const { review } = await reviewLaunch(page, directory, identity, "control", stage, "historical", symbol);
    creator.healthy();
    save(directory + "/launch-review.json", review);
    save(directory + "/prices.json", await prices(fork, review));
    if (mode === "review") return;
    const mined = await creator.sign(review, factory);
    await page.context().close();
    return { review, mined };
  }
  const launched = await launch();
  if (!launched) return;
  const config = creation(launched.mined.tx.data, launched.review);
  const address = addressValue(await fork.factory.predictVault(identity.creator, config.salt));
  stage("launch-reconciliation");
  const seed = await economics(fork, directory, launched.review, launched.mined, address);
  save(directory + "/launch.json", { config, seed });
  const vault = new Contract(address, FEE_VAULT_ABI, rpc);
  const url = new URL("/portfolio/" + address, origin);
  url.searchParams.set("chainId", "31337");
  url.searchParams.set("factory", factory.toLowerCase());
  async function trade(step: "buy" | "half" | "exit", held: bigint) {
    const dir = directory + "/" + step;
    mkdirSync(dir, { recursive: true });
    const buy = step === "buy";
    const kind = buy ? "buy" : "sell";
    const amount = buy ? holderBudget : step === "half" ? held / 2n : held;
    stage(step + "-review");
    const storageState = dir + "/after-buy.json";
    async function execute() {
      if (hasIntent(dir, kind)) {
        const review = previousReview(dir, kind, symbol);
        assert.equal(buy ? review.bound : review.shares, amount);
        const mined = await receiptOf(fork, dir, kind, true);
        if (buy && !existsSync(dir + "/history.json") && existsSync(storageState)) {
          const restored = await wallet(browser, fork, dir, "buyer", stage, { videoDir, storageState });
          await restored.page.goto(url.href, { waitUntil: "domcontentloaded" });
          await restored.page.locator("[data-live-block]").waitFor();
          await reconnect(restored, dir, mined.receipt.hash, review.shares, symbol);
          await restored.page.context().close();
        }
        return { review, mined };
      }
      assert(!hasIntent(dir, "buy-approval"), "RECONCILE_APPROVAL_FIRST");
      assert.equal(await vault.balanceOf(identity.creator), seed.direct.shares);
      assert.equal(await vault.balanceOf(identity.buyer), held);
      assert.equal(await vault.totalSupply(), seed.direct.shares + held);
      const buyer = await wallet(browser, fork, dir, "buyer", stage, { videoDir, reloadDuringBuy: buy });
      const { page } = buyer;
      page.setDefaultTimeout(90_000);
      await page.goto(url.href, { waitUntil: "domcontentloaded" });
      if (buy) await recoverReview(buyer, fork, dir, symbol, address);
      const review = await reviewTrade(page, dir, identity.assets, symbol, kind, amount, true, staticWeights, staticRate);
      const mined = await buyer.sign(review, address);
      if (buy) {
        await page.context().storageState({ path: storageState, indexedDB: true });
        stage("reconnect");
        await reconnect(buyer, dir, mined.receipt.hash, review.shares, symbol);
      }
      buyer.healthy();
      await page.context().close();
      return { review, mined };
    }
    const { review, mined } = await execute();
    stage(step + "-reconciliation");
    const result = await economics(fork, dir, review, mined, address);
    save(dir + "/settlement.json", result);
    return result;
  }
  const buy = await trade("buy", 0n);
  const half = await trade("half", buy.direct.after.shares);
  const exit = await trade("exit", half.direct.after.shares);
  assert.equal(await vault.balanceOf(identity.creator), seed.direct.shares);
  assert.equal(await vault.balanceOf(identity.buyer), 0n);
  const result = summary(seed, buy, half, exit);
  save(directory + "/summary.json", { ...result, end: await fork.head() });
  console.log(result);
  for (const file of ["rejected", "expired", "history"])
    assert(existsSync(directory + "/buy/" + file + ".json"), "RECOVERY_PROOF_INCOMPLETE");
}
try {
  await run(roles);
  save(attempt + "/result.json", { status: "passed" });
} catch (error) {
  const page = browser.contexts().flatMap(context => context.pages()).at(-1);
  if (page) await page.screenshot({ path: attempt + "/failure.png", fullPage: true });
  save(attempt + "/result.json", { status: "failed" });
  throw error;
} finally {
  for (const context of browser.contexts()) await context.close();
  await browser.close();
  rpc.destroy();
  app.destroy();
}
