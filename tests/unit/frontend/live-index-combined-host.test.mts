import { testDouble } from "../../helpers/test-double.cts";
import type { Backend } from "../../../frontend/src/fusion/core.ts";
import type { IndexHost } from "../../../frontend/src/fusion/index/originalHost.ts";
import type {
  Address,
  BlockRef,
} from "../../../frontend/src/fusion/live/types.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
const bundle = buildSync({
  entryPoints: ["src/fusion/index/combinedHost.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
  write: false,
});
const mod = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/index/combinedHost.ts"),
};
Function(
  "require",
  "module",
  "exports",
  bundle.outputFiles[0].text,
)(createRequire(import.meta.url), mod, mod.exports);
const block = { number: 123, hash: "0x123", timestamp: 456 };
const live = {
  chainId: 31337,
  quote: { address: "0xabc" },
  block,
  markets: [{ token: "legacy" }],
  warnings: [],
};
const legacy = { load: async () => ({ live }), redeem: () => 42 };
test("combined discovery retains legacy actions and reads deposits at the identical block", async () => {
  const host = mod.exports.combinedIndexHost(
    testDouble<Backend>(legacy),
    testDouble<IndexHost>({
      load: async (
        account: Address | undefined,
        signal: AbortSignal | undefined,
        supplied: BlockRef,
      ) => {
        assert.equal(supplied, block);
        return { live: { ...live, markets: [{ token: "deposit" }] } };
      },
    }),
  );
  assert.deepEqual((await host.load()).live!.markets, [
    { token: "legacy" },
    { token: "deposit" },
  ]);
  assert.equal(host.redeem, legacy.redeem);
  assert.equal(legacy.redeem(), 42);
});
test("missing index or wrong identity leaves legacy markets readable with explicit warning", async () => {
  for (const index of [
    {
      load: async () => {
        throw Error("missing");
      },
    },
    { load: async () => ({ live: { ...live, chainId: 8453 } }) },
  ]) {
    const snapshot = await mod.exports
      .combinedIndexHost(
        testDouble<Backend>(legacy),
        testDouble<IndexHost>(index),
      )
      .load();
    assert.deepEqual(snapshot.live!.markets, live.markets);
    assert.equal(snapshot.live!.warnings[0].code, "DEPLOYMENT_READ_FAILED");
  }
});

test("unified shell and detail never invoke aggregate loads or fallback on read failure", async () => {
  let nativeDetails = 0;
  const native = testDouble<Backend>({
    load: async () => { throw new Error("aggregate read forbidden"); },
    loadTokenSnapshot: async () => { nativeDetails++; return { kind: "ok", value: { live } }; },
  });
  let missing = false;
  const index = testDouble<IndexHost>({
    load: async () => { throw new Error("aggregate read forbidden"); },
    loadShell: async () => ({ kind: "ok", value: { live: { ...live, markets: [] } } }),
    loadTokenSnapshot: async () => ({ kind: "error", error: { code: missing ? "NOT_FOUND" : "READ_FAILED", message: "Unavailable" } }),
  });
  const host = mod.exports.combinedIndexHost(native, index);
  assert.ok(host.loadShell && host.loadTokenSnapshot);
  assert.equal((await host.loadShell()).kind, "ok");
  assert.equal((await host.loadTokenSnapshot({ chainId: 8453, address: "0xabc" })).kind, "error");
  assert.equal(nativeDetails, 0);
  missing = true;
  assert.equal((await host.loadTokenSnapshot({ chainId: 8453, address: "0xabc" })).kind, "ok");
  assert.equal(nativeDetails, 1);
});
