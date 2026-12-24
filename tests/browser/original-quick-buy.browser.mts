import { createAssetClient } from "../../frontend/src/fusion/assets/client.ts";
import { installAssetLoadFixture } from "../helpers/asset-load-fixture.mts";
import { catalogToken } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { stringValue } from "../helpers/assert-values.cts";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import type { WalletRequest } from "../helpers/browser-globals.js";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { Contract, JsonRpcProvider } from "ethers";

// Uses an unlocked Anvil account and checks real receipts and balances. Pinning
// catalog placement keeps changing trending rankings out of this regression.
const origin = new URL(process.env.FRONTEND_URL ?? "http://127.0.0.1:3176");
assert.equal(origin.hostname, "127.0.0.1");
const { manifest, localWalletRpc } = await (
  await fetch(new URL("/api/config", origin))
).json();
assert.equal(new URL(localWalletRpc).hostname, "127.0.0.1");
const rpc = new JsonRpcProvider(localWalletRpc, undefined, {
  cacheTimeout: -1,
});
assert.equal((await rpc.getNetwork()).chainId, 31337n);
await rpc.send("anvil_nodeInfo", []);
const signer = await rpc.getSigner(2);
const account = signer.address;
const abi = [
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
  "function symbol() view returns(string)",
];
const usdc = new Contract(manifest.settlementToken, abi, signer);
const spender = manifest.quickBuyRouter;
assert(spender, "Import the fork deployment with its Quick Buy router first");
const amount = 10_000_000n;
const tokens = [
  process.env.TEST_MARKET_TOKEN ?? "0x4b6472C7AfaE406F8A2C7939A1c86f50137fCCcC",
  "0x22aF33FE49fD1Fa80c7149773dDe5890D3c76F3b", // V1 via V3
  "0x2730260DafDce37038AF9BEAdfC4Ed1f5e54f166", // V4 via WETH
  "0xf002d2E7b0b85b741F8beF97844e9Af019f6CccC", // direct V5
];
assert(
  (await usdc.balanceOf(account)) >= amount * BigInt(tokens.length),
  "Fund Anvil account #2 with at least 40 USDC",
);
// TE has a registered pool but no fill for this amount at the pinned fork.
const unavailable = "0xa4CCdeaeB02e574aaF89EB39bCa73169327dcCcc";
const external = [...tokens.slice(1), unavailable].map((token) =>
  token.toLowerCase(),
);
const lookup = await createAssetClient((input, init) =>
  fetch(new URL(String(input), origin), init),
).read(
  {
    version: 2,
    kind: "lookup",
    scope: {
      chainId: 8453,
      deploymentId: manifest.contracts.factory.toLowerCase(),
    },
    addresses: external,
  },
  AbortSignal.timeout(46_000),
);
assert(lookup.kind === "ok" && lookup.value.kind === "lookup");
// The V1 purchase needs its launch transaction, which only the backend looks up.
const { rows, launchHints } = lookup.value;
assert.deepEqual(
  rows.map((row) => row.identity.address.toLowerCase()).sort(),
  external.toSorted(),
);
const assets = rows.map(({ identity, metadata }) => ({
  token: identity.address,
  name: metadata.name,
  symbol: metadata.symbol,
}));
const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await browserPage(context.newPage());
  page.setDefaultTimeout(60000);
  let connected = false;
  const submitted: unknown[] = [];
  await installAssetLoadFixture(page, origin.href, assets.map(asset => catalogToken(asset)), launchHints);
  await page.exposeFunction(
    "requestLocalWallet",
    async ({ method, params = [] }: WalletRequest) => {
      if (method === "eth_accounts") return connected ? [account] : [];
      if (method === "eth_requestAccounts") {
        connected = true;
        return [account];
      }
      if (method === "eth_sendTransaction") {
        const { from, to } = transactionEnvelope(params[0]);
        assert.equal(from.toLowerCase(), account.toLowerCase());
        assert(
          [usdc.target, spender].some(
            (address) => address.toLowerCase() === to.toLowerCase(),
          ),
        );
        const hash = await rpc.send(method, params);
        submitted.push(hash);
        return hash;
      }
      assert(
        /^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(
          method,
        ),
        method,
      );
      return rpc.send(method, params);
    },
  );
  await page.addInitScript(() => {
    window.ethereum = { request: (args) => window.requestLocalWallet(args) };
  });
  await page.goto(origin.href);
  const alerts = page.getByRole("region", { name: "Transaction alerts" });
  for (const [i, address] of tokens.entries()) {
    if (i === 2) {
      await page
        .getByRole("button", { name: "Grid", exact: true })
        .first()
        .click();
      await page.setViewportSize({ width: 390, height: 844 });
    }
    const token = new Contract(address, abi, rpc);
    const symbol = await token.symbol();
    const existingAllowance = i === 1 ? amount : 0n;
    if ((await usdc.allowance(account, spender)) !== existingAllowance)
      await (await usdc.approve(spender, existingAllowance)).wait();
    const before = await token.balanceOf(account);
    const quoteBefore = await usdc.balanceOf(account);
    const count = submitted.length;
    const buy = page
      .getByRole("button", { name: `Buy ${symbol} · 10`, exact: true })
      .first();
    const originalButton = await buy.elementHandle();
    await buy.click();
    const bought = page
      .getByText(new RegExp(`Bought .* ${symbol} .*Confirmed in block`))
      .first();
    try {
      await bought.waitFor();
    } catch (err) {
      console.error(
        (
          await page.locator('[role="alert"],[role="status"]').allTextContents()
        ).filter(Boolean),
      );
      throw err;
    }
    assert(
      await originalButton!.evaluate((button) => button.isConnected),
      "Quick Buy must keep the selected row mounted through wallet connection",
    );
    await originalButton!.dispose();
    assert.equal(page.url(), origin.href);
    assert.equal(context.pages().length, 1);
    assert.equal(quoteBefore - (await usdc.balanceOf(account)), amount);
    assert((await token.balanceOf(account)) > before);
    const hashes = submitted.slice(count);
    assert.equal(hashes.length, existingAllowance ? 1 : 2);
    const swapReceipt = await rpc.getTransactionReceipt(
      stringValue(hashes.at(-1)),
    );
    const row = buy.locator("xpath=ancestor::li");
    await expect
      .poll(async () => Number(await row.getAttribute("data-market-block")), {
        timeout: 60000,
      })
      .toBeGreaterThanOrEqual(swapReceipt!.blockNumber);
    const labels = existingAllowance ? [] : [`USDC approval for ${symbol}`];
    labels.push(`Quick Buy ${symbol}`);
    for (const [index, label] of labels.entries()) {
      const alert = alerts.getByRole("article", { name: label, exact: true });
      await expect(
        alert.getByText("10 USDC · Confirmed", { exact: true }),
      ).toBeVisible();
      await alert
        .getByRole("button", { name: "Copy transaction hash" })
        .click();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        hashes[index],
      );
      assert.equal(
        (await rpc.getTransactionReceipt(stringValue(hashes[index])))!.status,
        1,
      );
      await alert
        .getByRole("button", { name: "Dismiss transaction alert" })
        .click();
      await expect(alert).toHaveCount(0);
    }
    console.log(symbol, await bought.innerText(), hashes);
  }
  const count = submitted.length;
  await page
    .getByRole("button", { name: "Buy TE · 10", exact: true })
    .first()
    .click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "No executable USDC quote" })
      .first(),
  ).toBeVisible({ timeout: 30000 });
  assert.equal(submitted.length, count);
  await expect(alerts).toHaveCount(0);
} finally {
  await browser.close();
  rpc.destroy();
}
