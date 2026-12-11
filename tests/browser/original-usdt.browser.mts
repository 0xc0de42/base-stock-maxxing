import { installAssetLoadFixture } from "../helpers/asset-load-fixture.mts";
import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import { present } from "../../scripts/lib/values.cts";
import {
  recordValue,
  arrayValue,
  stringValue,
} from "../helpers/assert-values.cts";
import type { WalletRequest } from "../helpers/browser-globals.js";
import { emptyCatalogPage } from "../fork/cases/catalog-fixture.cts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";
import { Contract, Interface, JsonRpcProvider, parseUnits } from "ethers";

// Run on a disposable, seeded clone of the M6USDT local fork. Account 1
// needs 2 USDT and ETH for gas. Wallet calls use the unlocked Anvil account.
const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:3000");
const rpc = new URL(present(process.env.USDT_TEST_RPC));
for (const url of [origin, rpc]) assert.equal(url.hostname, "127.0.0.1");
const manifest = JSON.parse(
  await readFile(present(process.env.USDT_TEST_MANIFEST), "utf8"),
);
assert.equal(manifest.chainId, 31337);
const provider = new JsonRpcProvider(rpc.href, undefined, { cacheTimeout: -1 });
assert.equal((await provider.getNetwork()).chainId, 31337n);
await provider.send("anvil_nodeInfo", []);
const account = (await provider.getSigner(1)).address;
const erc = new Interface([
  "function balanceOf(address) view returns(uint256)",
  "function approve(address,uint256)",
]);
const usdt = new Contract(
  "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
  erc,
  provider,
);
const initial = await usdt.balanceOf(account);
const browser = await chromium.launch();
try {
  const page = await browserPage(
    browser.newPage({ viewport: { width: 390, height: 844 } }),
  );
  page.setDefaultTimeout(60000);
  const errors: unknown = [],
    writes: ReturnType<typeof transactionEnvelope>[] = [];
  page.on("pageerror", (e) => arrayValue(errors).push(e.message));
  let routerEnabled = true;
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: {
        configured: true,
        manifest: {
          ...manifest,
          usdtRouter: routerEnabled ? manifest.usdtRouter : undefined,
        },
      },
    }),
  );
  await page.route("**/api/assets?*", emptyCatalogPage);
  await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
  await installAssetLoadFixture(page, origin.href, []);
  await page.route("**/api/rpc", async (route) => {
    const body = route.request().postDataJSON();
    for (const call of [body].flat())
      assert(
        /^(eth_call|eth_chainId|eth_getCode|eth_blockNumber|eth_getLogs|eth_getBalance|eth_getBlockByNumber)$/.test(
          call.method,
        ),
      );
    await route.fulfill({
      json: await (
        await fetch(rpc, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json(),
    });
  });
  await page.exposeFunction(
    "localWallet",
    async ({ method, params = [] }: WalletRequest) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return [account];
      if (method === "eth_sendTransaction") {
        const tx = transactionEnvelope(params[0]);
        assert.equal(
          stringValue(recordValue(tx).from).toLowerCase(),
          account.toLowerCase(),
        );
        writes.push(tx);
      }
      return provider.send(method, params);
    },
  );
  await page.addInitScript(() => {
    window.ethereum = { request: (args) => window.localWallet(args) };
  });
  const panel = page
    .locator("section")
    .filter({
      has: page.getByRole("heading", { name: "USDT deposit and withdrawal" }),
    })
    .last();
  async function openMarket() {
    await page.goto(origin.href);
    const symbol = page
      .getByRole("button", { name: "Open M6USDT", exact: true })
      .first();
    await symbol.evaluate((el) =>
      el.scrollIntoView({ block: "center", behavior: "instant" }),
    );
    await symbol.click();
    await page
      .getByRole("heading", { name: "USDT deposit and withdrawal" })
      .waitFor();
  }
  await openMarket();
  await panel.getByLabel("Shares to mint").fill("20000");
  await panel.getByLabel("Basket purchase budget").fill("1");
  await panel.getByLabel("Maximum gross input").fill("2.0000001");
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true });
  await button("Prepare review").click();
  await expect(panel.getByRole("alert")).toContainText("6 decimal places");
  await panel.getByLabel("Maximum gross input").fill("2");
  await button("Prepare review").click();
  await button("Approve bounded amounts").waitFor();
  await expect(button("Confirm transaction")).toBeDisabled();
  await panel.getByLabel("Maximum gross input").fill("2000000");
  await expect(button("Approve bounded amounts")).toHaveCount(0);
  await button("Prepare review").click();
  await expect(panel.getByRole("alert")).toContainText("Insufficient");
  await expect(button("Confirm transaction")).toBeDisabled();
  assert.equal(writes.length, 0);
  await panel.getByLabel("Maximum gross input").fill("2");
  await button("Prepare review").click();
  async function approve(amount: bigint) {
    const count = writes.length;
    await button("Approve bounded amounts").click();
    await panel.getByText("passed", { exact: true }).waitFor();
    assert.equal(writes.length, count + 1);
    const args = erc.decodeFunctionData("approve", writes.at(-1)!.data);
    assert.equal(args[0].toLowerCase(), manifest.usdtRouter.toLowerCase());
    assert.equal(args[1], amount);
  }
  await approve(2000000n);
  const spendText = await panel.getByText(/Simulated net spend/).innerText();
  const toRaw = (text: string) =>
    parseUnits(text.match(/([\d.]+) USDT/)![1], 6);
  async function confirm() {
    await button("Confirm transaction").click();
    const receipt = await panel
      .getByText(/Transaction confirmed in block/)
      .innerText({ timeout: 60000 });
    const height = Number(receipt.match(/block (\d+)/)![1]);
    await expect
      .poll(async () =>
        Number(
          await page
            .locator("[data-live-block]")
            .getAttribute("data-live-block"),
        ),
      )
      .toBeGreaterThanOrEqual(height);
    assert.equal(
      writes.at(-1)!.to.toLowerCase(),
      manifest.usdtRouter.toLowerCase(),
    );
    return receipt;
  }
  const mint = await confirm();
  const after = await usdt.balanceOf(account);
  assert.equal(initial - after, toRaw(spendText));
  await panel.getByLabel("USDT action").selectOption("withdraw");
  await button("Prepare review").click();
  await approve(parseUnits("20000", 18));
  const receiveText = await panel.getByText(/Simulated proceeds/).innerText();
  const floor = await panel.getByText(/Minimum received ·/).innerText();
  assert.equal(toRaw(floor), (toRaw(receiveText) * 99n) / 100n);
  const redeem = await confirm();
  assert.equal((await usdt.balanceOf(account)) - after, toRaw(receiveText));
  assert.equal(writes.length, 4);
  routerEnabled = false;
  await openMarket();
  await expect(
    page.getByText("This deployment has no reviewed USDT router."),
  ).toBeVisible();
  assert.deepEqual(errors, []);
  console.log({ mint, spendText, redeem, receiveText, floor });
} finally {
  await browser.close();
  provider.destroy();
}
