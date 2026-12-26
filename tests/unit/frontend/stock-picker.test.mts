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

/** The opening tag of each row, which carries what a click or key press may do. */
function rowTags(language: "en" | "zh", selected: string[] = []) {
  const copy: Record<string, string> = messages[language];
  const html = mod.exports.render({ rows: [row(1, "stock-token", unverified), row(2, "stock-token", blockedBy), row(3, "token", blockedBy)]
    .map(item => ({ kind: "row", row: item })), list: { kind: "local" }, label: "Assets", selected: new Set(selected), full: false,
    toggle: () => {}, blocked: () => undefined, loading: false, emptyLabel: "",
    ui: { t: (key: string) => copy[key] ?? key, zh: language === "zh", f: new Proxy({}, { get: () => String }) } });
  return html.match(/<tr[^>]*data-row-key[^>]*>/g) ?? [];
}

test("the picker disables only the stocks this deployment can't trade, and says why", () => {
  for (const [language, reason] of [["en", "Can&#x27;t be bought yet"], ["zh", "暂不可购买"]] as const) {
    const [open, blocked, token] = rowTags(language);
    assert(open && blocked && token);
    assert(!open.includes("aria-disabled") && open.includes('tabindex="0"'));
    assert(blocked.includes('aria-disabled="true"') && !blocked.includes("tabindex") && blocked.includes(`title="${reason}"`));
    assert(!token.includes("aria-disabled"));
  }
});

test("a selected stock that can no longer be bought can still be removed", () => {
  const [, blocked] = rowTags("en", ["0x" + "2".padStart(40, "0")]);
  assert(blocked);
  assert(!blocked.includes("aria-disabled") && blocked.includes('tabindex="0"'));
});
