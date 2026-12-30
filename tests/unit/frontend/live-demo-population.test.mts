import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";

const built = await build({
  entryPoints: [
    new URL(
      "../../../frontend/src/fusion/live/demoPopulation.ts",
      import.meta.url,
    ).pathname,
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["ethers"],
  write: false,
});
const mod = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/live/demoPopulation.ts") &
      typeof import("../../../frontend/src/fusion/live/demoConfiguration.ts"),
};
Function(
  "require",
  "module",
  "exports",
  built.outputFiles[0].text,
)(createRequire(import.meta.url), mod, mod.exports);
const { defaultHistorySize } = mod.exports;
function demoPortfolio(index: number, historySize: number) {
  const result = mod.exports.demoPortfolio(index, historySize);
  assert.equal(result.kind, "ok");
  return result.value;
}

test("population selects standalone and combined index configuration, while keeping native dispatch", async () => {
  const compiled = await build({
    entryPoints: [
      new URL(
        "../../../frontend/src/fusion/live/demoConfiguration.ts",
        import.meta.url,
      ).pathname,
    ],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const loaded = {
    exports:
      {} as typeof import("../../../frontend/src/fusion/live/demoPopulation.ts") &
        typeof import("../../../frontend/src/fusion/live/demoConfiguration.ts"),
  };
  Function(
    "module",
    "exports",
    compiled.outputFiles[0].text,
  )(loaded, loaded.exports);
  const select = loaded.exports.demoIndexDeployment;
  const index = { issuanceModel: "deposit" as const, chainId: 31337 };
  assert.equal(select({ manifest: index }), index);
  assert.equal(
    select({ manifest: { venue: "clanker" as const }, indexDeployment: index }),
    index,
  );
  assert.equal(select({ manifest: { venue: "clanker" as const } }), undefined);
  const indexed = { issuanceModel: "clanker-vault", executionVersion: 5, routePolicyVersion: 1 };
  assert.equal(select({ manifest: indexed }), indexed);
  const native = { ...indexed, routePolicyVersion: 2 };
  assert.equal(select({ manifest: native }), native);
  assert.equal(select({ manifest: { ...native, routePolicyVersion: 3 } }), undefined);
  assert.equal(select({ manifest: { ...indexed, routePolicyVersion: undefined } }), undefined);
  assert.equal(select({ manifest: null }), undefined);
});

test("the historical cohort spans three years with a recent trading window and unique funded slots", () => {
  const history = Array.from({ length: defaultHistorySize }, (_, i) =>
    demoPortfolio(i, defaultHistorySize),
  );
  assert.equal(
    new Set(history.map((slot) => slot.form.symbol)).size,
    defaultHistorySize,
  );
  const span = 3 * 365 * 86400;
  const offsets = history.map(({ phase }) => {
    assert.equal(phase.kind, "history");
    return phase.offsetSeconds;
  });
  assert.equal(offsets[0], 0);
  assert.equal(offsets.at(-1), span);
  assert.equal(offsets.filter((t) => t >= span - 43200).length, 24);
  assert(
    offsets.every((value, index) => index === 0 || value > offsets[index - 1]),
  );
  assert(
    new Set(history.map((slot) => JSON.stringify(slot.form.picks))).size >= 40,
  );
  for (const { form, buyUsdcRaw } of history) {
    assert.equal(
      form.picks.reduce((sum, p) => sum + Number(p.weight), 0),
      100,
    );
    assert.equal(
      new Set(form.picks.map((p) => p.asset)).size,
      form.picks.length,
    );
    assert(buyUsdcRaw >= 1000000n && buyUsdcRaw <= 5000000n);
  }
  const next = demoPortfolio(defaultHistorySize, defaultHistorySize);
  assert.equal(next.phase.kind, "live");
  assert.deepEqual(
    next,
    demoPortfolio(defaultHistorySize, defaultHistorySize),
  );
  for (const [index, size] of [[-1, defaultHistorySize], [0, 1], [0, 1001]]) {
    const invalid = mod.exports.demoPortfolio(index, size);
    assert.equal(invalid.kind, "error");
    assert.equal(invalid.error.code, "INVALID_SLOT");
  }
});
