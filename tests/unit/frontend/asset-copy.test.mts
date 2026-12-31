import assert from "node:assert/strict";
import test from "node:test";
import { none, some, type AssetRow } from "@fusion/catalog-contracts";
import { projectFusion } from "../../../backend/src/assets/fusion.js";
import { blockedText, creatorTitle, metricCell, pickBlockedText, rowDeploymentAddress, rowImage, typeSourceText,
  type CellUi } from "../../../frontend/src/fusion/assetTable/cells.ts";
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

test("a row without an image, creator, blocked reason or owning deployment says none, and each known one is shown", () => {
  const row = portfolio(1, 0), creator = "0x" + "b".repeat(40), deploymentId = "0x" + "a".repeat(40);
  const metadata = (patch: Partial<AssetRow["metadata"]>): AssetRow => ({ ...row, metadata: { ...row.metadata, ...patch } });
  const capable = (capabilities: AssetRow["capabilities"]): AssetRow => ({ ...row, capabilities });

  assert.deepEqual(rowImage(row), none());
  // The page is served over https, so an http image would not load.
  assert.deepEqual(rowImage(metadata({ image: some("http://images.example/a.png") })), none());
  for (const image of ["https://images.example/a.png", "/demo-images/a.png", "data:image/png;base64,AA=="])
    assert.deepEqual(rowImage(metadata({ image: some(image) })), some(image));

  assert.deepEqual(creatorTitle(ui, metadata({ creator: none() })), none());
  assert.deepEqual(creatorTitle(ui, row), some(`Creator ${creator}`));
  const created = `Created ${new Date(now).toUTCString()}`;
  assert.deepEqual(creatorTitle(ui, metadata({ creator: none(), createdAtMs: some(now) })), some(created));
  assert.deepEqual(creatorTitle(ui, metadata({ createdAtMs: some(now) })), some(`Creator ${creator} · ${created}`));

  const verified = { status: "verified", deploymentId, block: { number: "25", hash: "0x" + "1".repeat(64) } } as const;
  assert.deepEqual(blockedText(ui, row), none());
  assert.deepEqual(blockedText(ui, capable({ ...verified, funding: true, redemption: true })), none());
  assert.deepEqual(blockedText(ui, capable({ ...verified, funding: true, redemption: false })), some("Funding verified, redemption unavailable"));
  assert.deepEqual(blockedText(ui, capable({ status: "unavailable", deploymentId, reason: "route-unavailable" })), some("No route available"));
  const token: AssetRow = { ...capable({ status: "unavailable", deploymentId, reason: "route-unavailable" }), classification: "token" };
  assert.deepEqual(blockedText(ui, token), some("Not verified yet. Can't be added to a basket"));
  assert.deepEqual(pickBlockedText(ui, token), blockedText(ui, token));
  // Portfolio shares are admitted for the exact basket, not by their row.
  assert.deepEqual(pickBlockedText(ui, { ...token, classification: "fusion-portfolio" }), none());

  // Quick Buy picks its transaction service by this address, so a name is never passed off as one.
  assert.deepEqual(rowDeploymentAddress(row), some(deploymentId));
  assert.deepEqual(rowDeploymentAddress(capable({ status: "unverified", deploymentId: "stocks-test" })), none());
  assert(row.extension.kind === "fusion");
  const factory = "0x" + "c".repeat(40);
  assert.deepEqual(rowDeploymentAddress({ ...row, extension: { ...row.extension, factory } }), some(factory));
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
  const token: AssetRow = { ...portfolio(1), classification: "token", provenance: ["clanker"] };
  assert.equal(typeSourceText(ui, { ...token, pairType: "ETH" }), typeSourceText(ui, token) + " · ETH");
  assert.equal(typeSourceText(ui, { ...token, pairType: "OTHER" }), typeSourceText(ui, token));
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
