import assert from "node:assert/strict";
import test from "node:test";
import { none, some, type AssetRow } from "@fusion/catalog-contracts";
import { projectFusion } from "../../../backend/src/assets/fusion.js";
import { metricCell, staleNotice, typeSourceText, type CellUi } from "../../../frontend/src/fusion/assetTable/cells.ts";
import { createFormat } from "../../../frontend/src/fusion/shell/format.ts";
import { startupStatusKey } from "../../../frontend/src/fusion/shell/navigation.ts";
import messages from "../../../frontend/src/fusion/i18n.json" with { type: "json" };

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 24);
const dictionary: Record<string, string> = messages.en;
const t: CellUi["t"] = (key, params) => {
  const copy = dictionary[key];
  assert(copy !== undefined, `Missing copy: ${key}`);
  return Object.entries(params ?? {}).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), copy);
};
const ui: CellUi = { t, zh: false, f: createFormat(false, t) };
const INTERNAL = /snapshot|registry|coverage|observed|\bfork\b|capabilit|\bstale\b|\bsource failed|no source|insufficient history|deployment|configured|stored-route|\bblock\b/i;

function portfolio(index: number, ageMs?: number, stale = false): AssetRow {
  const at = now - (ageMs ?? 0);
  const row = projectFusion({
    deploymentId: "0x" + "a".repeat(40), execution: { kind: "source-chain" }, address: "0x" + String(index).padStart(40, "0"),
    name: "Portfolio", symbol: "P" + index, creator: "0x" + "b".repeat(40), supply: 10n ** 18n,
    backing: { amount: 1_000_000n, valued: 1, total: 1 },
    block: { number: 25, hash: "0x" + "1".repeat(64), timestamp: Math.floor(at / 1000) }, fetchedAtMs: at,
  });
  const price = row.valuation.primary;
  assert.equal(price.status, "available");
  if (price.status !== "available") throw new Error("Expected a priced row");
  const context = { ...price.context, measuredAtMs: ageMs === undefined ? none<number>() : some(at) };
  return { ...row, valuation: { ...row.valuation, primary: stale ? { ...price, context, status: "stale", staleSinceMs: at } : { ...price, context } } };
}

test("one line dates the listed prices by their oldest stale measurement", () => {
  assert.equal(staleNotice(ui, [], now), undefined);
  assert.equal(staleNotice(ui, [portfolio(1, 0)], now), undefined);
  const old = [portfolio(1, 2 * DAY, true), portfolio(2, 3 * DAY, true)];
  assert.equal(staleNotice(ui, old, now), `Prices last updated ${ui.f.duration(3 * DAY / 1000)} ago`);
  assert.match(staleNotice(ui, [...old, portfolio(3, 0)], now) ?? "", /^Some prices last updated/);
  // An unknown time is never replaced by a guess.
  assert.equal(staleNotice(ui, [...old, portfolio(4, undefined, true)], now), "Some prices may be out of date");
});

test("a stale value is marked without a word beside it, and a missing one explains itself in the title", () => {
  const cell = metricCell(ui, portfolio(1, DAY, true), "unitValue");
  assert(cell.kind === "value" && cell.stale);
  assert.deepEqual(cell.notes, ["NAV/share"]);
  assert.match(cell.title, /May be out of date since/);
  assert.doesNotMatch(cell.title, INTERNAL);
  const missing = metricCell(ui, portfolio(1, 0), "volume24h");
  assert.equal(missing.kind, "missing");
  assert.doesNotMatch(missing.title, INTERNAL);
  assert.equal(typeSourceText(ui, portfolio(1, 0)), "Fusion portfolio");
});

test("list, loading and market copy never describes the implementation, in either language", () => {
  const areas = ["load.", "table.", "detail.", "launch.route.", "discover.", "portfolio.positionsOnDemand"];
  for (const [key, copy] of Object.entries(messages.en)) if (areas.some(area => key.startsWith(area))) assert.doesNotMatch(copy, INTERNAL, key);
  assert.deepEqual(Object.keys(messages.zh).sort(), Object.keys(messages.en).sort());
});

test("startup copy follows the address", () => {
  assert.equal(startupStatusKey("/"), "load.loading");
  assert.equal(startupStatusKey("/launch"), "load.launch");
  assert.equal(startupStatusKey("/portfolio/0x1"), "detail.loading");
});
