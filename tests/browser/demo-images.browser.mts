import { browserPage } from "../helpers/browser-runtime.cts";
import assert from "node:assert/strict";
import catalog from "../../frontend/config/demo-images.json" with { type: "json" };
import { chromium } from "@playwright/test";
const browser = await chromium.launch({ headless: true });
try {
  const page = await browserPage(
    browser.newPage({
      viewport: { width: 1440, height: 1000 },
    }),
  );
  await page.goto(process.env.FRONTEND_URL ?? "http://localhost:3000");
  await page.locator("[data-live-block]").waitFor({ timeout: 60000 });
  await page.waitForFunction(
    () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('img[src*="/demo-images/"]'),
      ).some(
        (image) =>
          image instanceof HTMLImageElement &&
          image.complete &&
          image.naturalWidth > 0,
      ),
    undefined,
    { timeout: 60000 },
  );
  const decoded = await page.evaluate(
    async (paths) => {
      let count = 0;
      for (let i = 0; i < paths.length; i += 4)
        await Promise.all(
          paths.slice(i, i + 4).map(async (path: string) => {
            const image = new Image();
            image.src = path;
            await image.decode();
            if (!image.naturalWidth || !image.naturalHeight)
              throw new Error("Image did not decode: " + path);
            count++;
          }),
        );
      return count;
    },
    catalog.images.map((image) => image.path),
  );
  assert.equal(decoded, 96);
  console.log(
    "PASS: minted portfolio artwork renders in the market list; all 96 bundled images decode in Chromium.",
  );
} finally {
  await browser.close();
}
