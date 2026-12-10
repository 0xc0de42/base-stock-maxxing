import { present } from "../../../scripts/lib/values.cts";
import type { Page } from "@playwright/test";
import type { CreateForm } from "../../../frontend/src/fusion/core.ts";
import type { Venue } from "../../../frontend/src/fusion/live/types.ts";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { installWallet } from "./browser-wallet.mts";
import { ForkContext } from "./fixture.mts";

export async function reviewWizard(
  qa: ForkContext,
  {
    form,
    initialVenue,
    configureBasket,
  }: {
    form: CreateForm;
    initialVenue?: Venue;
    configureBasket?: (tab: Page, form: CreateForm) => Promise<void>;
  },
  {
    allowed = [],
    ...walletOptions
  }: NonNullable<Parameters<typeof installWallet>[4]> & {
    allowed?: Parameters<typeof installWallet>[3];
  } = {},
) {
  const tab = await qa.page();
  const { account, calls } = await installWallet(
    tab,
    qa,
    2,
    [qa.manifest.settlementToken, qa.manifest.contracts.factory, ...allowed],
    walletOptions,
  );
  const factories = qa.deployments
    .map((d: { contracts: { factory: string } }) =>
      d.contracts.factory.toLowerCase(),
    )
    .sort()
    .join(",");
  const scope = [
    qa.manifest.chainId,
    factories,
    account.toLowerCase(),
    qa.manifest.chainId,
  ].join(":");
  // Restore a saved basket, then edit the identity and economic terms in the actual four-stage wizard.
  await tab.addInitScript(
    ({ scope, form }) => {
      localStorage.setItem(
        "fusion.launch.draft.v1:" + scope,
        JSON.stringify({ form, symbolEdited: true }),
      );
    },
    { scope, form: configureBasket ? { ...form, picks: [] } : form },
  );
  await tab.goto(qa.origin.href, { waitUntil: "domcontentloaded" });
  await tab.locator("[data-live-block]").first().waitFor();
  await tab
    .getByRole("button", { name: "Launch a market", exact: true })
    .first()
    .click();
  const venue = qa.manifest.venue === "bankr" ? "Bankr" : "Clanker";
  const picker = tab
    .getByRole("group", { name: "Launch venue" })
    .getByRole("button", { name: venue, exact: true });
  const first =
    initialVenue && initialVenue !== qa.manifest.venue
      ? initialVenue === "clanker"
        ? "Clanker"
        : "Bankr"
      : venue;
  const firstPicker = tab
    .getByRole("group", { name: "Launch venue" })
    .getByRole("button", { name: first, exact: true });
  await firstPicker.click();
  await expect(firstPicker).toHaveAttribute("aria-pressed", "true");
  await tab.locator("#fusion-create-name").fill(form.name);
  await tab.locator("#fusion-create-symbol").fill(form.symbol);
  await tab.getByRole("button", { name: /^02 / }).click();
  if (configureBasket) await configureBasket(tab, form);
  const size = tab.getByRole("button", { name: /^03 / });
  await expect(size).toBeEnabled({ timeout: 120000 });
  await size.click();
  await tab.locator("#fusion-create-seed").fill(form.seed);
  await tab.locator("#fusion-create-nav").fill(form.nav);
  await tab.locator("#fusion-create-creator").fill(present(form.creatorShares));
  await tab.getByRole("button", { name: /^04 / }).click();
  const summary = tab.locator("#launch-summary");
  // Use definition-list pairs to keep each assertion tied to its own label.
  const cell = (label: string) =>
    summary
      .locator("dt")
      .filter({ hasText: new RegExp("^" + label + "$") })
      .locator("../dd");
  const submit = tab.getByRole("button", {
    name: "Launch portfolio",
    exact: true,
  });
  if (first !== venue) {
    await expect(cell("Launch venue")).toHaveText(first);
    await expect(submit).toBeEnabled({ timeout: 180000 });
    const priorReview = await summary.innerText();
    const nextPlan = tab.waitForResponse(
      (r) =>
        new URL(r.url()).pathname ===
          "/api/" + qa.manifest.venue + "/prepare" && r.ok(),
      { timeout: 180000 },
    );
    await picker.click();
    await nextPlan;
    qa.result.venueSwitch = {
      initialVenue,
      target: qa.manifest.venue,
      priorReview,
    };
  }
  await expect(cell("Launch venue")).toHaveText(venue);
  for (const { weight } of form.picks)
    await expect(
      summary
        .locator("dd")
        .filter({ hasText: new RegExp("^" + weight + "%$") })
        .first(),
    ).toBeVisible();
  await expect(cell("Initial outstanding shares")).toHaveText(form.seed);
  await expect(cell("Buy fee")).toHaveText(form.buyTax + "%");
  await expect(cell("Sell fee")).toHaveText(form.sellTax + "%");
  await expect(cell("Accumulation")).toHaveText(form.acc + "%");
  await expect(cell("Retirement")).toHaveText(form.ret + "%");
  await expect(submit).toBeEnabled({ timeout: 180000 });
  assert(
    !calls.some((c) => c.method === "eth_sendTransaction"),
    "Opening the review prompted a transaction",
  );
  qa.result.review = await summary
    .locator("dl div:has(> dt)")
    .evaluateAll((rows) =>
      Object.fromEntries(
        rows.map((row) => [
          row.querySelector<HTMLElement>("dt")!.textContent,
          row.querySelector<HTMLElement>("dd")!.textContent,
        ]),
      ),
    );
  return { tab, account, calls, submit };
}

export function wizardForm(qa: ForkContext, id: string) {
  const { form } = qa.lib.demoPortfolio(0, 2, "ipfs://qa");
  return {
    ...form,
    name: id + " " + qa.manifest.venue + " portfolio",
    symbol: id + "QA",
    creatorShares: "1000",
    seed: "999999999",
    nav: "0.000000001",
    acc: "15",
    ret: "10",
    minStrategy: "0.000001",
  };
}
