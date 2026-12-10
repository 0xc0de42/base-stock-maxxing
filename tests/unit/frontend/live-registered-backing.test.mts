import { marketFixture } from "../../helpers/fixtures.cts";
import { testDouble } from "../../helpers/test-double.cts";
import type {
  LiveMarket,
  BlockRef,
  TokenMeta,
} from "../../../frontend/src/fusion/live/types.ts";
import type { AbstractProvider } from "ethers";
import assert from "node:assert/strict";
import test from "node:test";
import {
  BigNumberish,
  BytesLike,
  getAddress,
  Interface,
  toBeHex,
  ZeroAddress,
} from "ethers";

import { resolveRegisteredBacking } from "../../../frontend/src/fusion/live/registeredBacking.ts";
import {
  readSpotValuation,
  V4_EXTSLOAD_ABI,
} from "../../../frontend/src/fusion/live/valuation.ts";
const address = (n: BigNumberish) => getAddress(toBeHex(n, 20));
const quote = {
  address: address(1),
  name: "USD Coin",
  symbol: "USDC",
  decimals: 6,
};
const share = 10n ** 18n;
const first = { number: 12, hash: toBeHex(12, 32), timestamp: 1000 };
const second = { number: 13, hash: toBeHex(13, 32), timestamp: 1002 };
function market(
  id: string | number,
  assets: TokenMeta[] = [quote],
  collateral = [1_000_000n],
) {
  const token = {
    address: address(id),
    name: "Fixture " + id,
    symbol: "F" + id,
    decimals: 18,
  };
  return marketFixture({
    token,
    assets,
    collateral,
    outstanding: share,
    accumulationCash: 0n,
    retirementCash: 0n,
    pending: { creator: 0n, accumulation: 0n, retirement: 0n },
    routes: {},
    pool: {
      currency0: quote.address,
      currency1: token.address,
      hooks: getAddress(ZeroAddress),
      fee: 3000,
      tickSpacing: 60,
    },
  });
}
async function snapshot(
  markets: LiveMarket[],
  block: BlockRef,
  extraCandidates: string[] = [],
  modifyDirect = () => {},
) {
  const registry = new Set(
    [...markets.map((m) => m.token.address), ...extraCandidates].map((a) =>
      a.toLowerCase(),
    ),
  );
  const iface = new Interface(V4_EXTSLOAD_ABI);
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async () => block,
    call: async (tx: { blockTag: unknown; data: BytesLike }) => {
      assert.equal(tx.blockTag, block.number);
      const [slots] = iface.decodeFunctionData("extsload", tx.data);
      return iface.encodeFunctionResult("extsload", [
        slots.map((_: unknown, i: number) =>
          toBeHex(i % 2 ? 1n : 1n << 96n, 32),
        ),
      ]);
    },
  };
  for (const m of markets)
    m.valuation = await readSpotValuation(
      testDouble<AbstractProvider>(provider),
      {
        venue: "clanker",
        maxSupply: "0",
        contracts: {
          factory: address(1),
          implementation: address(2),
          adapter: address(3),
          executor: address(4),
          guard: address(5),
          inventory: address(6),
        },
        chainId: 31337,
        settlementToken: quote.address,
        native: { manager: address(99) },
      },
      quote,
      m,
      block,
      registry,
    );
  modifyDirect();
  resolveRegisteredBacking(markets, block, quote.address, registry);
}
test("a later A backing change revalues existing A collateral in B while both pool marks stay fixed", async () => {
  const a = market(10),
    b = market(11, [a.token, quote], [share / 4n, 123n]);
  b.routes[a.token.address.toLowerCase()] = [a.pool];
  b.accumulationCash = 5n;
  await snapshot([b, a], first);
  assert.deepEqual(b.valuation!.assetValuesQuote, [250_000n, 123n]);
  assert.equal(b.valuation!.navQuote, 250_128n);
  a.collateral = [2_000_000n];
  await snapshot([a, b], second);
  assert.equal(b.valuation!.basis, "recursive-backing");
  assert.equal(b.valuation!.navQuote, 500_128n);
  assert.deepEqual(b.valuation!.assetValuesQuote, [500_000n, 123n]);
  assert.deepEqual(b.collateral, [share / 4n, 123n]);
  assert.equal(a.valuation!.poolPriceQuote, share);
  assert.equal(b.valuation!.poolPriceQuote, share);
});
test("full backing prices a holding even when A per-share NAV rounds to zero", async () => {
  const a = market(10, [quote], [3n]),
    b = market(11, [a.token], [2n * share]);
  a.outstanding = 4n * share;
  await snapshot([a, b], first);
  assert.equal(a.valuation!.navQuote, 0n);
  assert.equal(b.valuation!.backingQuote, 1n);
});
test("unverified, stale, zero-supply, zero-backing and unpriced children propagate unknown", async () => {
  for (const mode of [
    "missing",
    "absent mark",
    "stale hash",
    "stale number",
    "zero supply",
    "zero backing",
    "unpriced",
    "invalid input",
  ]) {
    const a = market(10),
      b = market(11, [a.token, quote], [share, 7n]);
    b.routes[a.token.address.toLowerCase()] = [a.pool];
    if (mode === "zero supply") a.outstanding = 0n;
    if (mode === "zero backing") a.collateral = [0n];
    if (mode === "unpriced") a.assets = [market(77).token];
    if (mode === "invalid input") b.collateral[0] = -1n;
    await snapshot(
      mode === "missing" ? [b] : [b, a],
      first,
      [a.token.address],
      () => {
        if (mode === "absent mark") delete a.valuation;
        if (mode === "stale hash")
          a.valuation!.block = { ...first, hash: second.hash };
        if (mode === "stale number")
          a.valuation!.block = { ...first, number: second.number };
      },
    );
    assert.equal(b.valuation!.navQuote, undefined, mode);
    assert.equal(b.valuation!.backingQuote, undefined, mode);
    assert.equal(b.valuation!.assetValuesQuote[0], undefined, mode);
    if (mode !== "invalid input") {
      assert.equal(b.valuation!.assetValuesQuote[1], 7n, mode);
      assert.equal(b.valuation!.poolPriceQuote, share, mode);
    }
  }
});
test("self and indirect cycles stop; four edges resolve and a fifth stays unknown", async () => {
  const chain = [market(10)];
  for (let i = 1; i <= 5; i++)
    chain.push(market(10 + i, [chain[i - 1].token], [share]));
  await snapshot(chain, first);
  assert.equal(chain[4].valuation!.navQuote, 1_000_000n);
  assert.equal(chain[5].valuation!.navQuote, undefined);
  for (const child of [chain[0], chain[2]]) {
    chain[0].assets = [child.token];
    await snapshot([...chain].reverse(), second);
    assert(chain.every((m) => m.valuation!.navQuote === undefined));
  }
});
