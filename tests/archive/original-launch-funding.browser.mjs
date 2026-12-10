import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import {frontend} from "../helpers/paths.cjs";

// Exercise the mounted review in isolation, with browser storage and no RPC or wallet.
const { outputFiles } = await build({
  stdin: { resolveDir: frontend, contents: `
    import { createElement } from "react";
    import { createRoot } from "react-dom/client";
    import { OriginalLaunchReview } from "./src/fusion/live/OriginalLaunchReview";
    const root = createRoot(document.getElementById("root"));
    window.show = ({ account = "0xaa", factory = "0xff", chainId = 31337, seed = "10" } = {}) =>
      root.render(createElement(OriginalLaunchReview, {
        account, form: { seed }, wrongNetwork: chainId !== 31337,
        snapshot: { account, chainId, factory, quote: { decimals: 6, symbol: "USDC" } },
        backend: { manifest: { chainId, contracts: { factory } } }
      }));
    window.show();
  ` }, jsx: "automatic", bundle: true, write: false, define: { "process.env.NODE_ENV": '"production"' },
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => console.error(error));
  await page.route("http://review.test/**", route => route.request().url().endsWith("bundle.js")
    ? route.fulfill({ contentType: "text/javascript", body: outputFiles[0].text })
    : route.fulfill({ contentType: "text/html", body: '<div id="root"></div><script src="/bundle.js"></script>' }));
  await page.goto("http://review.test");
  const mode = page.getByLabel("Basket funding"), reserve = page.getByLabel(/Reserve and creator/);
  const minimum = page.getByLabel("Minimum creator shares"), uri = page.getByLabel(/metadata JSON URI/);
  const schedule = page.getByRole("checkbox");
  await mode.selectOption("withQuote");
  await reserve.fill("2.123456");
  await minimum.fill("1.25");
  await uri.fill("ipfs://portfolio");
  await schedule.check();
  await page.reload();
  await expect(mode).toHaveValue("withQuote");
  await expect(reserve).toHaveValue("2.123456");
  await expect(minimum).toHaveValue("1.25");
  await expect(uri).toHaveValue("ipfs://portfolio");
  await expect(schedule).toBeChecked();
  const key = await page.evaluate(() => localStorage.key(0));
  const saved = await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  assert.deepEqual(saved, { mode: "withQuote", reserveBudget: "2.123456", minimumCreatorShares: "1.25",
    metadataURI: "ipfs://portfolio", antiSnipeEnabled: true });

  for (const scope of [{ account: "0xbb" }, { factory: "0xee" }]) {
    await page.evaluate(scope => window.show(scope), scope);
    await expect(reserve).toHaveValue("");
    await expect(mode).toHaveValue("inKind");
    await reserve.fill("3");
  }
  await page.evaluate(() => window.show({ chainId: 8453 }));
  await expect(reserve).toHaveCount(0);
  await page.evaluate(() => window.show({ account: "0xAA" }));
  await expect(reserve).toHaveValue("2.123456");

  await reserve.fill("0.0000001");
  await minimum.fill("10");
  await uri.fill("javascript:example");
  await expect(reserve).toHaveValue("0.0000001");
  await page.reload();
  for (const input of [reserve, minimum, uri]) await expect(input).toHaveValue("");
  await expect(schedule).toBeChecked();

  await page.evaluate(k => localStorage.setItem(k, JSON.stringify({
    mode: "bad", minimumCreatorShares: -1, reserveBudget: "1e9", antiSnipeEnabled: "true",
    metadataURI: [], plan: { simulation: "passed" }, approvals: ["approved"], signature: "injected"
  })), key);
  await page.reload();
  await expect(mode).toHaveValue("inKind");
  for (const input of [reserve, minimum, uri]) await expect(input).toHaveValue("");
  await expect(schedule).not.toBeChecked();
  await expect(page.getByRole("button")).toHaveText("Prepare launch review");
  await page.evaluate(k => localStorage.setItem(k, "{"), key);
  await page.reload();
  await expect(reserve).toHaveValue("");
  console.log("PASS scoped launch funding reload, validation, and fresh review");
} finally {
  await browser.close();
}
