import { testDouble } from "../../helpers/test-double.cts";
import {
  marketFixture as completeMarket,
  deploymentFixture,
} from "../../helpers/fixtures.cts";
import type {
  Address,
  PoolKey,
} from "../../../frontend/src/fusion/live/types.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AbiCoder,
  Interface,
  getAddress,
  keccak256,
  toBeHex,
  ZeroAddress,
} from "ethers";

import * as api from "../../../frontend/src/fusion/live/valuation.ts";
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const coder = AbiCoder.defaultAbiCoder(),
  Q96 = 1n << 96n;
const block = {
  number: 77,
  hash: `0x${"cd".repeat(32)}`,
  timestamp: 1_800_000_000,
};
const manager = A(1),
  q = A(100),
  middle = A(150),
  a = A(200),
  shares = A(300);
const key = (x: Address, y: Address): PoolKey => ({
  currency0: BigInt(x) < BigInt(y) ? x : y,
  currency1: BigInt(x) < BigInt(y) ? y : x,
  fee: 3000,
  tickSpacing: 60,
  hooks: getAddress(ZeroAddress),
});
const poolId = (k: PoolKey) =>
  keccak256(
    coder.encode(
      ["address", "address", "uint24", "int24", "address"],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
    ),
  );
function providerFixture(
  rows: [PoolKey, bigint, bigint?][],
  options: { chainId?: bigint; rpcFailure?: boolean; reorg?: boolean } = {},
) {
  const words = new Map<string, string>(),
    calls: string[][] = [],
    iface = new Interface(api.V4_EXTSLOAD_ABI);
  for (const [k, sqrt, liquidity = 1000n] of rows) {
    const slot = keccak256(
      coder.encode(["bytes32", "uint256"], [poolId(k), 6n]),
    );
    // Nonzero tick/protocol/lp-fee bits must not leak into the low-160-bit price.
    words.set(
      slot.toLowerCase(),
      toBeHex(sqrt | (12345n << 160n) | (3000n << 208n), 32),
    );
    words.set(
      toBeHex(BigInt(slot) + 3n, 32).toLowerCase(),
      toBeHex(liquidity, 32),
    );
  }
  const provider = {
    getNetwork: async () => ({ chainId: options.chainId ?? 31337n }),
    getBlock: async (height: unknown) => {
      assert.equal(height, 77);
      return options.reorg ? { ...block, hash: `0x${"ef".repeat(32)}` } : block;
    },
    call: async (tx: { to: string; blockTag?: number; data: string }) => {
      assert.equal(tx.to, manager);
      assert.equal(tx.blockTag, 77);
      const decoded = iface.parseTransaction({ data: tx.data });
      calls.push(decoded!.args[0]);
      if (options.rpcFailure) throw new Error("RPC unavailable");
      return iface.encodeFunctionResult("extsload", [
        decoded!.args[0].map(
          (slot: string) => words.get(slot.toLowerCase()) ?? toBeHex(0, 32),
        ),
      ]);
    },
  };
  return { provider, calls };
}
const meta = (address: Address, decimals: number, symbol: string) => ({
  address,
  decimals,
  symbol,
  name: symbol,
});
const quote = meta(q, 6, "USDC");
const manifest = deploymentFixture({
  venue: "clanker",
  settlementToken: q,
  native: { poolManager: manager },
});
function marketFixture() {
  return completeMarket({
    token: meta(shares, 18, "BASK"),
    assets: [meta(a, 18, "ASSET"), quote],
    collateral: [5n * 10n ** 18n, 100_000_000n],
    routes: { [a.toLowerCase()]: [key(q, a)], [q.toLowerCase()]: [] },
    pool: key(q, shares),
    outstanding: 100n * 10n ** 18n,
    maxSupply: 1000n * 10n ** 18n,
    inventory: 900n * 10n ** 18n,
    accumulationCash: 2_000_000n,
    retirementCash: 3_000_000n,
    pending: {
      accumulation: 500_000n,
      retirement: 500_000n,
      creator: 50_000_000_000n,
    },
    creatorCredit: 10_000_000_000n,
    unclaimedRevenue: 9_999_000_000n,
  });
}

test("V4 sparse storage uses canonical pool ID, slot 6 and liquidity offset 3 at one block", async () => {
  const k = key(q, a),
    sqrt = Q96 * 1_000_000n;
  const f = providerFixture([[k, sqrt, 123456789n]]);
  const states = await api.readV4SpotStates(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    manager,
    [k, k],
    block,
  );
  assert.equal(api.poolIdOf(k), poolId(k));
  assert.equal(f.calls.length, 1);
  assert.equal(
    f.calls[0].length,
    2,
    "Duplicate pools should not produce extra storage reads",
  );
  assert.deepEqual(states.get(poolId(k)), {
    sqrtPriceX96: sqrt,
    liquidity: 123456789n,
  });
  const [slot0, slot3] = api.v4PoolStateSlots(k);
  assert.equal(BigInt(slot3) - BigInt(slot0), 3n);
});

test("Spot valuation respects 6/18 decimals, outstanding supply, and only treasury cash belonging to holders", async () => {
  const m = marketFixture();
  const f = providerFixture([
    [key(q, a), Q96 * 1_000_000n],
    [m.pool, Q96 * 2_000_000n],
  ]);
  const v = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    manifest,
    quote,
    m,
    block,
  );
  assert.deepEqual(v.assetValuesQuote, [5_000_000n, 100_000_000n]);
  assert.equal(v.strategyCashQuote, 6_000_000n);
  assert.equal(v.backingQuote, 111_000_000n);
  assert.equal(
    v.navQuote,
    1_110_000n,
    "1.11 quote units per whole share, not per fixed cap",
  );
  assert.equal(v.poolPriceQuote, 250_000n, "0.25 quote units per whole share");
  assert(
    v.warnings.some(
      (x: { code: string }) => x.code === "UNCLAIMED_FEES_EXCLUDED",
    ),
  );
  assert.equal(v.basis, "v4-spot");
});

test("Both currency orientations and 6/18 decimal directions use raw-unit ratios without dollar assumptions", async () => {
  for (const [
    quoteDecimals,
    assetDecimals,
    reverse,
    sqrt,
    amount,
    expected,
  ] of [
    [6, 18, false, Q96 * 1_000_000n, 5n * 10n ** 18n, 5_000_000n],
    [6, 18, true, Q96 / 1_000_000n, 5n * 10n ** 18n, 4_999_999n],
    [18, 6, false, Q96 / 1_000_000n, 5_000_000n, 5n * 10n ** 18n],
    [18, 6, true, Q96 * 1_000_000n, 5_000_000n, 5n * 10n ** 18n],
  ] as const) {
    const quoteAddress = reverse ? a : q,
      assetAddress = reverse ? q : a,
      k = key(q, a);
    const states = new Map([
      [poolId(k), { sqrtPriceX96: sqrt, liquidity: 1n }],
    ]);
    const ratio = api.spotRatioForRoute(
      quoteAddress,
      assetAddress,
      [k],
      states,
    );
    assert(ratio, `${quoteDecimals}/${assetDecimals}, reverse=${reverse}`);
    assert.equal((amount * ratio.denominator) / ratio.numerator, expected);
  }
});

test("Multihop spot ratios preserve precision until the final valuation and reject disconnected routes", () => {
  const first = key(q, middle),
    second = key(middle, a);
  const states = new Map([
    [poolId(first), { sqrtPriceX96: Q96 / 2n, liquidity: 1n }],
    [poolId(second), { sqrtPriceX96: Q96 * 2n, liquidity: 1n }],
  ]);
  const ratio = api.spotRatioForRoute(q, a, [first, second], states);
  assert.equal(
    (3n * ratio!.denominator) / ratio!.numerator,
    3n,
    "1/4 ×4 must not round the intermediate raw amount to zero",
  );
  assert.equal(api.spotRatioForRoute(q, a, [second, first], states), undefined);
  assert.equal(api.spotRatioForRoute(q, a, [], states), undefined);
  assert.equal(api.spotRatioForRoute(q, q, [first, first], states), undefined);
});

test("Missing pool, zero active liquidity or failed reads leave NAV unknown instead of pricing an asset at zero", async () => {
  for (const rows of [
    [],
    [[key(q, a), Q96 * 1_000_000n, 0n]],
    [[key(q, a), 0n, 1000n]],
  ] satisfies [PoolKey, bigint, bigint?][][]) {
    const f = providerFixture(rows),
      m = marketFixture();
    const v = await api.readSpotValuation(
      testDouble<import("ethers").AbstractProvider>(f.provider),
      manifest,
      quote,
      m,
      block,
    );
    assert.equal(v.assetValuesQuote[0], undefined);
    assert.equal(
      v.assetValuesQuote[1],
      100_000_000n,
      "Known quote collateral remains exact",
    );
    assert.equal(v.backingQuote, undefined);
    assert.equal(v.navQuote, undefined);
  }
  const failed = providerFixture([], { rpcFailure: true });
  const v = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(failed.provider),
    manifest,
    quote,
    marketFixture(),
    block,
  );
  assert.equal(v.navQuote, undefined);
  assert(
    v.warnings.some(
      (x: { code: string }) => x.code === "POOL_STATE_UNAVAILABLE",
    ),
  );
});

test("Zero outstanding supply has no per-share NAV; reorgs and wrong-chain reads invalidate marks", async () => {
  const m = marketFixture(),
    rows: [PoolKey, bigint, bigint?][] = [
      [key(q, a), Q96 * 1_000_000n],
      [m.pool, Q96 * 2_000_000n],
    ];
  const closed = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(
      providerFixture(rows).provider,
    ),
    manifest,
    quote,
    { ...m, outstanding: 0n },
    block,
  );
  assert.equal(closed.navQuote, undefined);
  const reorg = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(
      providerFixture(rows, { reorg: true }).provider,
    ),
    manifest,
    quote,
    m,
    block,
  );
  assert.equal(reorg.backingQuote, undefined);
  assert.equal(reorg.poolPriceQuote, undefined);
  assert(
    reorg.warnings.some(
      (x: { code: string }) => x.code === "VALUATION_BLOCK_UNAVAILABLE",
    ),
  );
  const chain = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(
      providerFixture(rows, { chainId: 1n }).provider,
    ),
    manifest,
    quote,
    m,
    block,
  );
  assert.equal(chain.navQuote, undefined);
  assert(
    chain.warnings.some(
      (x: { code: string }) => x.code === "VALUATION_CHAIN_MISMATCH",
    ),
  );
});

test("Base fork V3 and V4 launch marks price WETH-paired assets in USDC", async () => {
  const f = JSON.parse(
    await readFile(
      new URL(
        "../../../frontend/test/fixtures/clanker-v3-pricing-fork.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const provider = {
    call: async (tx: { blockTag: unknown; to: string; data: string }) => {
      assert.equal(tx.blockTag, f.block.number);
      const result = f.calls[tx.to.toLowerCase() + " " + tx.data.toLowerCase()];
      assert.ok(result, "unexpected pricing read");
      return result;
    },
  };
  const amounts = [];
  for (const { token, pool } of f.pools) {
    const ratio = await api.registeredLaunchSpot(
      testDouble<import("ethers").AbstractProvider>(provider),
      f.quote,
      token,
      f.block,
      pool,
      undefined,
      new Map(),
    );
    amounts.push((1_000_000n * ratio!.numerator) / ratio!.denominator);
  }
  assert.deepEqual(amounts, [5733459533275901883797n, 122882505922393251n]);
  const states = await api.readV4SpotStates(
    testDouble<import("ethers").AbstractProvider>(provider),
    api.BASE_POOL_MANAGER,
    [f.v4.key],
    f.block,
  );
  const v4 = await api.registeredLaunchSpot(
    testDouble<import("ethers").AbstractProvider>(provider),
    f.quote,
    f.v4.token,
    f.block,
    undefined,
    f.v4.key,
    states,
  );
  assert.equal(
    (1_000_000n * v4!.numerator) / v4!.denominator,
    340479348052585109947268n,
  );
  const ethPool = key(getAddress(ZeroAddress), f.v4.token);
  const wethPool = key(f.v4.key.currency1, f.v4.token);
  // Pick inverse sqrt prices because the token changes ordering against ETH vs WETH.
  const wrapped = new Map([
    [poolId(wethPool), { sqrtPriceX96: Q96 * 2n, liquidity: 1n }],
  ]);
  const native = new Map([
    [poolId(ethPool), { sqrtPriceX96: Q96 / 2n, liquidity: 1n }],
  ]);
  const ethMark = await api.registeredLaunchSpot(
    testDouble<import("ethers").AbstractProvider>(provider),
    f.quote,
    f.v4.token,
    f.block,
    undefined,
    ethPool,
    native,
  );
  const wethMark = await api.registeredLaunchSpot(
    testDouble<import("ethers").AbstractProvider>(provider),
    f.quote,
    f.v4.token,
    f.block,
    undefined,
    wethPool,
    wrapped,
  );
  assert.equal(
    ethMark!.numerator * wethMark!.denominator,
    wethMark!.numerator * ethMark!.denominator,
  );
  const { token, pool } = f.pools[0];
  const lookup = Object.keys(f.calls).find(
    (key) =>
      key.includes(token.slice(2).toLowerCase()) && key.includes("0x1698ee82"),
  );
  assert(lookup);
  f.calls[lookup] = coder.encode(["address"], [ZeroAddress]);
  await assert.rejects(
    api.registeredLaunchSpot(
      testDouble<import("ethers").AbstractProvider>(provider),
      f.quote,
      token,
      f.block,
      pool,
      undefined,
      new Map(),
    ),
    /Unregistered V3/,
  );
});

test("registered spot prices value in-kind backing and isolate missing constituent marks", async () => {
  const m = marketFixture();
  m.routes[a.toLowerCase()] = [];
  const f = providerFixture([[m.pool, Q96]]);
  const mark = () =>
    Promise.resolve({ numerator: 10n ** 12n, denominator: 1n });
  const v = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    manifest,
    quote,
    m,
    block,
    new Set(),
    mark,
  );
  assert.equal(v.basis, "registered-pool-spot");
  assert.deepEqual(v.assetValuesQuote, [5000000n, 100000000n]);
  assert.equal(v.backingQuote, 111000000n);

  m.executionRoutes = { [a.toLowerCase()]: { kind: "v4" as const, pools: [] } };
  const typedInKind = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    { ...manifest, executionVersion: 2 },
    quote,
    m,
    block,
    new Set(),
    mark,
  );
  assert.deepEqual(
    typedInKind.assetValuesQuote,
    v.assetValuesQuote,
    "V2 in-kind-only collateral retains its registered spot mark",
  );
  assert.equal(typedInKind.navQuote, v.navQuote);

  m.assets.push(meta(middle, 18, "UNPRICED"));
  m.collateral.push(100n);
  const incomplete = await api.readSpotValuation(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    manifest,
    quote,
    m,
    block,
    new Set(),
    async (token: string) => {
      if (token === middle) throw new Error("unavailable");
      return mark();
    },
  );
  assert.deepEqual(incomplete.assetValuesQuote, [
    5000000n,
    100000000n,
    undefined,
  ]);
  assert.equal(incomplete.navQuote, undefined);
});
