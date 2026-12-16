import assert from "node:assert/strict";
import { expect as baseExpect } from "@playwright/test";
import { activityKey, validTransactions } from "../../frontend/src/fusion/live/activity.js";
import { formatTokenAmount } from "../../frontend/src/fusion/live/units.js";
import { save } from "../../scripts/contracts/strategy-journal.mts";
import { recordValue } from "./assert-values.cts";
import { capture } from "./launch-pair.mts";
import { origin, type PresetFork } from "./preset-fork.mts";
import { button, reviewTrade, row, staticRate, staticWeights } from "./v6-review.mts";
import { entries, type wallet } from "./v6-wallet.mts";

const expect = baseExpect.configure({ timeout: 60_000 });
type Buyer = Awaited<ReturnType<typeof wallet>>;
export const holderBudget = 2_000_000n;

export async function recoverReview(buyer: Buyer, fork: PresetFork, directory: string, symbol: string, address: string) {
  const { page } = buyer;
  const { assets } = fork.identity;
  const nonce = () => fork.rpc.getTransactionCount(fork.identity.buyer, "pending");
  const initial = await nonce();
  const quote = (amount: bigint) => reviewTrade(page, directory, assets, symbol, "buy", amount, true, staticWeights, staticRate);
  const rejected = await quote(holderBudget);
  await buyer.reject(rejected, address);
  const alert = page.getByRole("alert").filter({ hasText: /reject|denied/i }).first();
  await expect(alert).toBeVisible();
  await expect(page.getByText("Approve the USDC limit in your wallet.", { exact: true })).toBeHidden();
  await capture(page, directory, "rejected");
  const original = await quote(holderBudget);
  await page.getByLabel("USDC to spend", { exact: true }).fill("3");
  const confirm = button(page, "Confirm buy");
  await expect(confirm).toHaveCount(0);
  await expect(button(page, "Review quote")).toBeEnabled();
  const changed = await quote(3_000_000n);
  assert(changed.gross > original.gross && changed.shares > original.shares);
  const pending = await fork.rpc.getBlock("pending");
  assert(pending);
  save(directory + "/changed.json", { original, changed, pending: pending.timestamp });
  // Use the real local pending clock. Never fast-forward a shared fork.
  console.log("Waiting for the reviewed quote to expire", pending.timestamp);
  await expect.poll(async () => (await fork.rpc.getBlock("pending"))?.timestamp,
    { timeout: 390_000, intervals: [10_000] }).toBeGreaterThan(pending.timestamp + 300);
  await confirm.click();
  const expired = page.getByRole("alert").filter({ hasText: /expired/i }).first();
  await expect(expired).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await capture(page, directory, "expired");
  buyer.healthy();
  assert.equal(await nonce(), initial);
  save(directory + "/expired.json", { initial, pending: (await fork.rpc.getBlock("pending"))?.timestamp,
    message: await expired.innerText() });
}

export async function reconnect(buyer: Buyer, directory: string, hash: string, shares: bigint, symbol: string) {
  const { page } = buyer;
  await buyer.disconnect();
  const connect = button(page, "Connect wallet");
  await expect(connect).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await connect.click();
  await expect(row(page, "Your shares").locator("span[title]")).toHaveAttribute("title", formatTokenAmount(shares, 18) + " " + symbol);
  const matches = (await entries(page)).filter(entry => entry.hashes.includes(hash));
  assert.equal(matches.length, 1);
  assert.equal(matches[0].status, "confirmed");
  const raw = await page.evaluate(key => localStorage.getItem(key), activityKey(matches[0].scope));
  assert(raw);
  const history = validTransactions(recordValue(JSON.parse(raw)).transactions);
  assert.equal(history.filter(tx => tx.hash === hash && tx.status === "confirmed").length, 1);
  await capture(page, directory, "reconnected");
  await page.goto(origin.href, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^My holdings/ }).click();
  await expect(page.locator("p").filter({ hasText: hash })).toContainText("confirmed");
  await capture(page, directory, "activity");
  buyer.healthy();
  save(directory + "/history.json", { matches, history });
}
