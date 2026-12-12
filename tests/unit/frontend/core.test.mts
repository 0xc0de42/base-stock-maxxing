import { recordValue, stringValue } from "../../helpers/assert-values.cts";
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
const bundle = await build({
  stdin: {
    contents:
      'export * from "./src/fusion/core"; export * from "./src/fusion/demo";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const api = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("decimal amounts retain precision without a network SDK", () => {
  for (const [amount, decimals, expected] of [
    [0n, 18, "0"],
    [1n, 18, "0.000000000000000001"],
    [1000000000000000001n, 18, "1.000000000000000001"],
    [-12500n, 3, "-12.5"],
    [12n, 0, "12"],
  ])
    assert.equal(api.formatUnits(amount, decimals), expected);
  assert.equal(api.parseAmount("1.000000000000000001"), 1000000000000000001n);
  assert.equal(api.displayUnits(499236856202832475273365n, 18, 4), "499,236.8562");
  assert.equal(api.displayUnits(1n, 18, 4), "<0.0001");
  assert.equal(api.displayUnits(-1n, 18, 4), ">-0.0001");
  assert.equal(api.displayUnits(0n, 6, 2), "0");
  assert.equal(api.displayUnits(1234567n, 6, 6), "1.234567");
  assert.equal(api.displayUnits(1234567n, 6, 2), "1.23");
  assert.equal(api.displayUnits(1234567n, 6, 2, true), "1.24");
});
test("all demo portfolios reference existing synthetic assets", async () => {
  const backend = api.createDemoBackend(api.buildDemoChain(), () => undefined);
  const snapshot = await backend.load();
  assert.equal(snapshot.user, null);
  assert(snapshot.indexes.length > 0);
  assert(
    Object.values(snapshot.assets).every((a) =>
      stringValue(recordValue(a).name).endsWith("(demo)"),
    ),
  );
  for (const market of snapshot.indexes)
    for (const asset of market.assets)
      assert(snapshot.assets[api.low(asset)], `Missing ${asset}`);
});
test("demo mint updates in-memory balances and emits progress", async () => {
  const account = "0x0000000000000000000000000000000000000001";
  const backend = api.createDemoBackend(api.buildDemoChain(), () => account);
  const before = await backend.load(account),
    market = before.indexes[0];
  const balance = before.user.usd,
    owned = before.user.shares[api.low(market.token)] ?? 0n;
  const quote = api.quoteMint(before, market, api.WAD);
  assert.equal(quote.issue, undefined);
  const progress: string[] = [];
  await backend.mint(market, api.WAD, quote.usd + api.WAD, (step: string) =>
    progress.push(step),
  );
  const after = await backend.load(account);
  assert(after.user.usd < balance);
  assert.equal(after.user.shares[api.low(market.token)], owned + api.WAD);
  assert(progress.includes("confirming"));
});
test("a disconnected demo account cannot transact", async () => {
  const backend = api.createDemoBackend(api.buildDemoChain(), () => undefined);
  const snapshot = await backend.load();
  await assert.rejects(
    backend.mint(snapshot.indexes[0], api.WAD, api.WAD, () => {}),
    /err.connect/,
  );
});
