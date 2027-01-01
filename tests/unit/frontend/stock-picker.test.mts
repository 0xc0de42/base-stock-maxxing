import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";
import { none, type AssetRow } from "@fusion/catalog-contracts";
import { frontend, frontendRequire } from "../../helpers/paths.cts";
import messages from "../../../frontend/src/fusion/i18n.json" with { type: "json" };

const compiled = buildSync({
  stdin: { contents: `import { createElement } from "react"; import { renderToStaticMarkup } from "react-dom/server";
    import { AssetPickerTable } from "./src/fusion/create/AssetPickerTable";
    export const render = props => renderToStaticMarkup(createElement(AssetPickerTable, props));`, resolveDir: frontend, loader: "tsx" },
  jsx: "automatic", bundle: true, platform: "node", format: "cjs", write: false, packages: "external",
});
const mod = { exports: {} as { render(props: object): string } };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(frontendRequire, mod, mod.exports);

const missing = { status: "unavailable", reason: "not-reported" } as const;
function row(id: number, classification: AssetRow["classification"], capabilities: AssetRow["capabilities"]): AssetRow {
  return { identity: { chainId: 8453, address: "0x" + String(id).padStart(40, "0") }, execution: { kind: "source-chain" }, classification,
    provenance: [classification === "stock-token" ? "stocks" : "clanker"],
    metadata: { name: "Name " + id, symbol: "SYM" + id, image: none(), creator: none(), createdAtMs: none() },
    valuation: { primary: missing, alternatives: [] }, returns: { "1h": missing, "4h": missing, "12h": missing, "24h": missing },
    supplyValue: missing, volume24h: missing, holders: missing, capabilities, extension: { kind: "none" } };
}
const blockedBy = { status: "unavailable", deploymentId: "test", reason: "route-unavailable" } as const;
const unverified = { status: "unverified", deploymentId: "test" } as const;
const verified = { status: "verified", deploymentId: "test", funding: true, redemption: true, block: { number: "1", hash: "0x" + "1".repeat(64) } } as const;

/** The opening tag of each row, which carries what a click or key press may do. */
function rowTags(language: "en" | "zh", selected: string[] = []) {
  const copy: Record<string, string> = messages[language];
  const html = mod.exports.render({ rows: [row(1, "stock-token", unverified), row(2, "stock-token", blockedBy), row(3, "token", blockedBy),
    row(4, "token", verified)]
    .map(item => ({ kind: "row", row: item })), list: { kind: "local" }, label: "Assets", selected: new Set(selected), full: false,
    toggle: () => {}, blocked: () => undefined, loading: false, emptyLabel: "",
    ui: { t: (key: string) => copy[key] ?? key, zh: language === "zh", f: new Proxy({}, { get: () => String }) } });
  return html.match(/<tr[^>]*data-row-key[^>]*>/g) ?? [];
}

test("the picker lists unavailable stocks and tokens, disables them and says why", () => {
  for (const [language, stockReason, tokenReason] of [
    ["en", "Can&#x27;t be bought yet", "Not verified yet. Can&#x27;t be added to a basket"],
    ["zh", "暂不可购买", "尚未验证，暂不可加入篮子"],
  ] as const) {
    const [open, stock, token, ready] = rowTags(language);
    assert(open && stock && token && ready);
    for (const tag of [open, ready]) assert(!tag.includes("aria-disabled") && tag.includes('tabindex="0"'));
    for (const [tag, reason] of [[stock, stockReason], [token, tokenReason]] as const)
      assert(tag.includes('aria-disabled="true"') && !tag.includes("tabindex") && tag.includes(`title="${reason}"`));
  }
});

test("a selected stock or token that became unavailable can still be removed", () => {
  const rows = rowTags("en", ["2", "3"].map(id => "0x" + id.padStart(40, "0")));
  for (const blocked of [rows[1], rows[2]]) {
    assert(blocked);
    assert(!blocked.includes("aria-disabled") && blocked.includes('tabindex="0"'));
  }
});
