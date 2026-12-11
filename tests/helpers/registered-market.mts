import { expect, type Page } from "@playwright/test";

/** A freshly created portfolio can arrive in a buffered discovery snapshot. */
export async function registeredMarket(page: Page, address: string, symbol: string) {
  await page.getByRole("textbox", { name: "Search", exact: true }).fill(symbol);
  const row = page.locator(`#markets [data-row-key="${address}" i]`);
  await expect.poll(async () => {
    if (await row.isVisible()) return true;
    const update = page.getByRole("button", { name: "Show update", exact: true });
    if (await update.isVisible()) await update.click();
    return row.isVisible();
  }, { timeout: 120000, message: "New registered portfolio is discoverable after accepting its snapshot" }).toBe(true);
  return row;
}
