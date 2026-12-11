import { catalogQuery, catalogToken, fulfillCatalog } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { present } from "../../scripts/lib/values.cts";
import { arrayValue } from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Interface } from "ethers";
import { chromium, expect } from "@playwright/test";

// Run against the original frontend and a seeded local fork. RPC access is read-only.
const manifest = JSON.parse(
  await readFile(present(process.env.FUSION_PICKER_MANIFEST), "utf8"),
);
const rpc = new URL(present(process.env.FUSION_PICKER_RPC));
const origin = new URL(present(process.env.FRONTEND_URL));
for (const url of [rpc, origin])
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
assert.equal(manifest.chainId, 31337);
const factory = new Interface([
  "function vaultOf(address) view returns(address)",
  "function isVault(address) view returns(bool)",
]);
const browser = await chromium.launch();
try {
  const page = await browserPage(
    browser.newPage({ viewport: { width: 390, height: 844 } }),
  );
  const errors: unknown = [];
  page.on("pageerror", (e) => arrayValue(errors).push(e.message));
  let state = "populated",
    overlap: string | null;
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { configured: true, manifest } }),
  );
  await page.route("**/api/rpc", async (route) => {
    const body = route.request().postDataJSON();
    const calls = Array.isArray(body) ? body : [body];
    assert(
      calls.every((call) =>
        [
          "eth_call",
          "eth_chainId",
          "eth_getCode",
          "eth_getBlockByNumber",
          "eth_blockNumber",
          "eth_getLogs",
          "eth_getBalance",
        ].includes(call.method),
      ),
    );
    const response = await fetch(rpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    for (const reply of Array.isArray(json) ? json : [json]) {
      const call = calls.find((call) => call.id === reply.id);
      if (state === "empty" && call.method === "eth_getLogs") reply.result = [];
      if (
        state === "mismatch" &&
        call.method === "eth_call" &&
        ["vaultOf", "isVault"].some(method =>
          call.params[0].data.startsWith(present(factory.getFunction(method)).selector))
      ) {
        reply.result = "0x" + "00".repeat(32);
      }
    }
    await route.fulfill({ json });
  });
  const external = {
    token: "0x0000000000000000000000000000000000000091",
    symbol: "CATALOG",
    name: "Catalog token",
  };
  await page.route("**/api/v1/assets?*", route => {
    const query = catalogQuery(route.request().url());
    const rows = query.sources.includes("clanker") ? [
      overlap ? { ...external, token: overlap, symbol: "OVERLAP" } : external,
      ...Array.from({ length: 222 }, (_, i) => ({
        token: "0x" + (i + 1000).toString(16).padStart(40, "0"),
        name: "Paging fixture", symbol: "PAGE" + i,
      })),
    ].filter(row => `${row.token} ${row.name} ${row.symbol}`.toLowerCase().includes(query.search.toLowerCase())) : [];
    const start = query.cursor.kind === "some" ? Number(query.cursor.value) : 0;
    const end = start + query.pageSize;
    return fulfillCatalog(route, rows.slice(start, end).map(row => catalogToken(row)), end < rows.length ? String(end) : null);
  });
  async function openPicker() {
    await page.goto(origin.href);
    await page
      .getByRole("button", { name: "Launch a market", exact: true })
      .first()
      .click();
    await page.getByRole("button", { name: "02 Vault", exact: true }).click();
  }
  const picker = page.locator("#launch-assets");
  const tab = (name: string) =>
    picker.getByRole("button", { name, exact: true });
  await openPicker();
  await tab("Fusion").click();
  await expect(tab("Fusion")).toBeInViewport();
  const bounds = await tab("Fusion").boundingBox();
  assert(bounds!.x >= 0 && bounds!.x + bounds!.width <= 390);
  const fusionRow = picker.locator("tbody tr").first();
  await expect(fusionRow).toBeVisible();
  overlap = await fusionRow
    .locator('td:nth-child(2) [title^="0x"]')
    .getAttribute("title");
  const symbol = await fusionRow
    .locator("td:nth-child(2) .font-bold")
    .textContent();
  await fusionRow.click();
  await tab("All").click();
  const catalogRow = picker.getByRole("row").filter({ hasText: "CATALOG" });
  // Seeded registries may occupy the first visible page before external candidates.
  for (let pageIndex = 0; pageIndex < 5 && await catalogRow.count() === 0; pageIndex++) {
    const count = await picker.locator("tbody tr").count();
    await picker.getByRole("button", { name: "Load more assets", exact: true }).click();
    await expect.poll(() => picker.locator("tbody tr").count()).toBeGreaterThan(count);
  }
  await expect(catalogRow).toBeVisible();
  const firstPageCount = await picker.locator("tbody tr").count();
  await picker.getByRole("button", { name: "Load more assets", exact: true }).click();
  await expect.poll(() => picker.locator("tbody tr").count()).toBeGreaterThan(firstPageCount);
  await picker.getByRole("row").filter({ hasText: "CATALOG" }).click();
  await page.getByRole("button", { name: "Spread 100%" }).click();
  const drafts = () =>
    page.evaluate(
      () =>
        JSON.parse(
          localStorage.getItem(
            Object.keys(localStorage).find((key) =>
              key.startsWith("fusion.launch.draft"),
            )!,
          )!,
        ) as { form: import("../../frontend/src/fusion/core.ts").CreateForm },
    );
  const picks = (await drafts()).form.picks;
  assert.deepEqual(
    picks.map((item) => Number(item.weight)),
    [50, 50],
  );

  await openPicker();
  await expect(picker.locator(`tbody [title="${overlap}"]`)).toHaveCount(1);
  await expect(
    picker.getByText(present(symbol), { exact: true }).first(),
  ).toBeVisible();
  await tab("Fusion").click();
  const search = picker.locator("input").first();
  await search.fill("no-such-portfolio");
  await expect(
    picker.getByText("No matching assets in the loaded pages."),
  ).toBeVisible();
  await search.fill(overlap!.toLowerCase());
  await expect(picker.locator("tbody tr")).toHaveCount(1);
  await expect(fusionRow).toHaveAttribute("aria-selected", "true");
  await search.fill("");
  await picker.getByRole("button", { name: /Selected/ }).click();
  await expect(picker.locator("tbody tr")).toHaveCount(2);
  await expect(picker.locator("tbody").getByText("CATALOG", { exact: true })).toBeVisible();
  assert.deepEqual((await drafts()).form.picks, picks);

  for (state of ["mismatch", "empty"]) {
    await openPicker();
    await tab("Fusion").click();
    await expect(picker.locator("tbody tr")).toHaveCount(0);
    if (state === "empty")
      await expect(
        picker.getByText("No Fusion portfolios registered."),
      ).toBeVisible();
    else
      await expect(picker.getByRole("alert")).toContainText(
        "could not be verified",
      );
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      symbol,
      token: overlap,
      factory: manifest.contracts.factory,
      picks,
      viewport: 390,
      verified: [
        "registered",
        "overlap",
        "search",
        "reload",
        "contract cursor pagination",
        "mapping mismatch",
        "empty",
      ],
    }),
  );
} finally {
  await browser.close();
}
