import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
const compiled = await build({
  entryPoints: ["src/fusion/core.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { buildPlan, defaultForm } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`
);
const token = `0x${"1".repeat(40)}`;
const snapshot = {
  factory: {
    usd: `0x${"2".repeat(40)}`,
    maxSupply: 10n ** 27n,
    minimumLiquidity: 0n,
  },
  assets: {
    [token]: { address: token, source: "clanker-public-index", pool: null },
  },
  user: null,
};
test("live selections report the missing launch integration without simulated zero-amount errors", () => {
  const form = {
    ...defaultForm(snapshot),
    picks: [{ asset: token, weight: "100" }],
  };
  const plan = buildPlan(snapshot, form);
  assert.equal(plan.ok, false);
  assert(plan.errors.includes("err.create.liveNotConnected"));
  for (const key of ["ineligible", "zeroAmount", "amount"])
    assert(!plan.errors.includes(`err.create.${key}`));
  assert.equal(
    plan.cfg,
    null,
    "An unavailable live launch must remain blocked",
  );
  const invalid = buildPlan(snapshot, { ...form, nav: "0" });
  assert(
    invalid.errors.includes("err.create.amount"),
    "Actual invalid input still gets validated",
  );
});
