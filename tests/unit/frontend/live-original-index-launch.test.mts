import type { CreateForm } from "../../../frontend/src/fusion/core.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
const compiled = buildSync({
  stdin: {
    contents:
      'export { indexInputFromOriginalForm } from "./src/fusion/index/originalIndexLaunch"; export { defaultForm } from "./src/fusion/core";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const mod = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/index/originalIndexLaunch.ts") &
      typeof import("../../../frontend/src/fusion/core.ts"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const { indexInputFromOriginalForm, defaultForm } = mod.exports;

test("original wizard maps total USDC and identity to deposit issuance without native supply or reserve knobs", () => {
  const form: CreateForm = {
    ...defaultForm(null),
    name: "Portfolio",
    symbol: "PF",
    description: "My basket",
    seed: "850",
    nav: "1",
    creatorShares: "5",
    buyTax: "2",
    sellTax: "2",
    picks: [
      { asset: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69", weight: "100" },
    ],
    image: "https://example.test/image.png",
    website: "https://example.test",
    twitter: "https://x.com/example",
    slippage: "1",
  };
  const input = indexInputFromOriginalForm(form, "850");
  assert.equal(input.budgetUsdc, "850");
  assert.deepEqual(input.picks, [
    { address: form.picks[0].asset, weight: "100" },
  ]);
  assert.equal("seed" in input, false);
  assert.equal("nav" in input, false);
  assert.equal("creatorShares" in input, false);
  assert.equal("reserveBudget" in input, false);
  assert.equal("buyTax" in input, false);
  const metadata = JSON.parse(
    decodeURIComponent(
      input.metadataURI!.slice("data:application/json,".length),
    ),
  );
  assert.equal(metadata.image, form.image);
  assert.equal(metadata.links.website, form.website);
  assert.equal(metadata.links.twitter, form.twitter);
  assert.equal(metadata.description, form.description);
  assert.equal(metadata.symbol, form.symbol);
});
