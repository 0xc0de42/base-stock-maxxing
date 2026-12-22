import assert from "node:assert/strict";
import { expect, type Locator } from "@playwright/test";
import { parseUnits } from "ethers";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Amount's hover text carries the exact decimal; the visible text is deliberately rounded.
 * Keep exact accounting assertions independent of grouping and the display precision. */
export function parseDisplayedAmount(
  exact: string,
  text: string,
  symbol: string,
  decimals: number,
): bigint {
  const suffix = ` ${symbol}`;
  assert(exact.endsWith(suffix), `Unexpected exact amount unit: ${exact}`);
  const raw = parseUnits(exact.slice(0, -suffix.length), decimals);
  const match = new RegExp(`^(<)?([\\d,]+(?:\\.\\d+)?) ${escape(symbol)}$`).exec(text);
  assert(match, `Unexpected visible amount: ${text}`);
  const shown = match[2].replaceAll(",", "");
  const shownRaw = parseUnits(shown, decimals);
  if (match[1]) {
    assert(raw > 0n && raw < shownRaw, `${text} does not bound ${exact}`);
  } else {
    if (shownRaw === 0n) assert.equal(raw, 0n, "A positive amount must use the visible less-than bound instead of zero");
    const places = shown.split(".")[1]?.length ?? 0;
    assert(places <= decimals);
    const unit = 10n ** BigInt(decimals - places);
    assert(raw >= shownRaw && raw - shownRaw < unit, `${text} does not round down ${exact}`);
  }
  return raw;
}

export async function exactAmount(scope: Locator, symbol: string, decimals: number) {
  const amount = scope.getByTitle(new RegExp(`^[\\d]+(?:\\.\\d+)? ${escape(symbol)}$`));
  await expect(amount).toHaveCount(1);
  await expect(amount).toBeVisible();
  const exact = await amount.getAttribute("title");
  assert(exact);
  const text = await amount.innerText();
  return { raw: parseDisplayedAmount(exact, text, symbol, decimals), exact, text };
}
