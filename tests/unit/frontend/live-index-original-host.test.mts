import type { TokenMeta } from "../../../frontend/src/fusion/live/types.ts";
import type { IndexMarket } from "../../../frontend/src/fusion/index/types.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
const compiled = buildSync({
  entryPoints: [
    new URL(
      "../../../frontend/src/fusion/index/originalHost.ts",
      import.meta.url,
    ).pathname,
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const mod = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/index/originalHost.ts"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const { indexLiveMarket } = mod.exports;
const token: TokenMeta = {
  address: "0x1111111111111111111111111111111111111111",
  name: "Asset",
  symbol: "ASSET",
  decimals: 18,
};
const market: IndexMarket = {
  address: "0x2222222222222222222222222222222222222222",
  creator: "0x3333333333333333333333333333333333333333",
  name: "Portfolio",
  symbol: "PORT",
  metadataURI: "",
  supply: 6n * 10n ** 18n,
  userShares: 2n * 10n ** 18n,
  holdings: [
    {
      token,
      amount: 12n * 10n ** 18n,
      route: {
        kind: "v3" as const,
        tokens: ["0x4444444444444444444444444444444444444444", token.address],
        fees: [3000],
      },
      valueUsdc: 12000000n,
    },
  ],
  backingUsdc: 12000000n,
  closed: false,
  block: { number: 123, hash: "0x" + "ab".repeat(32), timestamp: 1000 },
};
test("original UI projection preserves proportional backing without inventing native liquidity or fixed supply", () => {
  const result = indexLiveMarket(market, 100, 900);
  assert.equal(result.issuanceModel, "deposit");
  assert.equal(result.valuation!.backingQuote, 12000000n);
  assert.equal(result.valuation!.navQuote, 2000000n);
  assert.equal(result.valuation!.poolPriceQuote, undefined);
  assert.equal(result.maxSupply, 0n);
  assert.equal(result.inventory, 0n);
  assert.equal(result.unclaimedRevenue, null);
  assert.equal(result.userShares, market.userShares);
  assert.equal(result.executionRoutes![token.address].kind, "v3");
  assert.deepEqual(result.collateral, [market.holdings[0].amount]);
  assert.equal(result.launchBlock, 100);
  assert.equal(result.launchedAt, 900);
});
test("unpriced and closed portfolios never synthesize a NAV or executable pool price", () => {
  const missing = indexLiveMarket({ ...market, backingUsdc: undefined }, 100);
  assert.equal(missing.valuation!.navQuote, undefined);
  assert.equal(missing.valuation!.basis, "unavailable");
  const closed = indexLiveMarket(
    { ...market, supply: 0n, backingUsdc: 0n, closed: true },
    100,
  );
  assert.equal(closed.valuation!.navQuote, undefined);
  assert.equal(closed.valuation!.poolPriceQuote, undefined);
  assert.equal(closed.closed, true);
});
