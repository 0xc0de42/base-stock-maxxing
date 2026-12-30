import type { TokenMeta } from "../../../frontend/src/fusion/live/types.ts";
import type { IndexMarket } from "../../../frontend/src/fusion/index/types.ts";
import messages from "../../../frontend/src/fusion/i18n.json" with { type: "json" };
import type { OriginalIndexDetailProps } from "../../../frontend/src/fusion/index/OriginalIndexDetail.tsx";
import test from "node:test";
import assert from "node:assert/strict";
import { frontend, frontendRequire } from "../../helpers/paths.cts";
import { testDouble } from "../../helpers/test-double.cts";
import { buildSync } from "esbuild";
const compiled = buildSync({
  stdin: {
    contents: 'export * from "./src/fusion/index/originalHost"; export * from "./src/fusion/index/OriginalIndexDetail";',
    resolveDir: frontend,
  },
  jsx: "automatic",
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const mod = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/index/originalHost.ts") &
      typeof import("../../../frontend/src/fusion/index/OriginalIndexDetail.tsx"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  frontendRequire,
  mod,
  mod.exports,
);
const { indexLiveMarket, OriginalIndexDetail } = mod.exports;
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
  // A backing of zero is a known value, unlike a missing one.
  const empty = indexLiveMarket({ ...market, backingUsdc: 0n }, 100);
  assert.equal(empty.valuation!.navQuote, 0n);
  assert.equal(empty.valuation!.basis, "registered-pool-spot");
  const closed = indexLiveMarket(
    { ...market, supply: 0n, backingUsdc: 0n, closed: true },
    100,
  );
  assert.equal(closed.valuation!.navQuote, undefined);
  assert.equal(closed.valuation!.poolPriceQuote, undefined);
  assert.equal(closed.closed, true);
});

test("index detail renders the verified block's totals, retaining quantities without prices and isolating wallet shares", () => {
  const { createElement } = frontendRequire("react");
  const { renderToStaticMarkup } = frontendRequire("react-dom/server");
  const copy: Record<string, string> = messages.en;
  const unavailable = async (): Promise<never> => { throw new Error("Read-only render"); };
  function render(source: IndexMarket, account: OriginalIndexDetailProps["account"] = market.creator, executionVersion: 2 | 5 = 2,
    options: Partial<OriginalIndexDetailProps> = {}): string {
    const live = indexLiveMarket(source, 100);
    const props: OriginalIndexDetailProps = {
      t: (key) => copy[key] ?? key,
      client: testDouble({ manifest: { executionVersion } }), account, market: live, wrongNetwork: false,
      snapshot: {
        chainId: 31337, factory: "0x5555555555555555555555555555555555555555", venue: "clanker",
        block: source.block, markets: [live], account: market.creator, warnings: [],
        quote: { address: "0x4444444444444444444444444444444444444444", decimals: 6, name: "USD Coin", symbol: "USDC" },
      },
      signer: unavailable, session: unavailable, onBack: unavailable, onConfirmed: unavailable,
      onConnect: unavailable, onSwitchNetwork: unavailable, ...options,
    };
    return renderToStaticMarkup(createElement(OriginalIndexDetail, props));
  }
  const next = {
    ...market, supply: 107n * 10n ** 18n, backingUsdc: 214000000n,
    block: { number: 124, hash: "0x" + "cd".repeat(32), timestamp: 1002 },
    holdings: [{ ...market.holdings[0], amount: 214n * 10n ** 18n, valueUsdc: 214000000n }],
  };
  const text = render(next).replace(/<[^>]+>/g, " ");
  for (const expected of ["107 PORT", "2 PORT", "214 USDC", "214 ASSET", "2 USDC"]) {
    assert.ok(text.includes(expected), expected);
  }
  assert.match(render(next), /data-snapshot-block="124"/);
  assert.doesNotMatch(text, /Snapshot block/);
  assert.match(text, /Deposit\s+Redeem/);
  assert.match(render(next, market.creator, 5).replace(/<[^>]+>/g, " "), /Buy with USDC\s+Sell to USDC/);
  const partial = render({ ...next, backingUsdc: undefined, holdings: [{ ...next.holdings[0], valueUsdc: undefined }] }, token.address);
  assert.match(partial, /214 ASSET/);
  assert.doesNotMatch(partial, /\d+ USDC|2 PORT/);
  // The verified read still belongs to another wallet, so nothing can be quoted yet.
  assert.match(partial, /disabled=""[^>]*>Connecting…/);
  // A missing wallet or a wrong network is an action on the button itself.
  assert.match(render(next, market.creator, 2, { account: undefined }), /<button(?![^>]*disabled=)[^>]*data-fusion-mega[^>]*>Connect wallet/);
  assert.match(render(next, market.creator, 2, { account: undefined, wrongNetwork: true }), /<button(?![^>]*disabled=)[^>]*data-fusion-mega[^>]*>Switch to Base/);
  assert.match(render(next), /<button(?![^>]*disabled=)[^>]*data-fusion-mega[^>]*>Review quote/);
});
