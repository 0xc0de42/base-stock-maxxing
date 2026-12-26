import { testDouble } from "../../helpers/test-double.cts";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { Interface, ZeroAddress, solidityPacked } from "ethers";

const compiled = buildSync({
  entryPoints: [
    new URL(
      "../../../frontend/src/fusion/live/basketRoutes.ts",
      import.meta.url,
    ).pathname,
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["ethers"],
});
const loaded = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/live/basketRoutes.ts"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  loaded,
  loaded.exports,
);
const {
  discoverV3BasketRoutes,
  quoteV3BasketCandidates,
  encodeV3ExactOutputPath,
  BASKET_WETH,
} = loaded.exports;
type Discover = typeof discoverV3BasketRoutes;
/** Discovery and quote together, the way the index client runs them. */
async function quoteV3BasketExactOutput(provider: Parameters<Discover>[0], token: Parameters<Discover>[1], amount: bigint,
  at: Parameters<Discover>[2]) {
  return accepted(await quoteV3BasketCandidates(provider, accepted(await discoverV3BasketRoutes(provider, token, at)), amount, at));
}
function accepted<T>(result: { kind: "ok"; value: T } | { kind: "error"; error: { message: string } }): T {
  assert(result.kind === "ok", result.kind === "error" ? result.error.message : undefined);
  return result.value;
}
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const TOKEN = "0x9999999999999999999999999999999999999999";
const block = { number: 12, hash: "0x" + "ab".repeat(32), timestamp: 1000 };
const abi = new Interface([
  "function getPool(address,address,uint24) view returns(address)",
  "function token0() view returns(address)",
  "function token1() view returns(address)",
  "function fee() view returns(uint24)",
  "function liquidity() view returns(uint128)",
  "function slot0() view returns(uint160,int24,uint16,uint16,uint16,uint8,bool)",
  "function factory() view returns(address)",
  "function WETH9() view returns(address)",
  "function quoteExactOutput(bytes,uint256) returns(uint256,uint160[],uint32[],uint256)",
]);
function fixture({
  failDirect = false,
  failAll = false,
  stale = false,
  empty = false,
  chainId = 31337n,
  factory = FACTORY,
  liquidity = 1000n,
  unreadable = false,
  amountIn = 50n,
} = {}) {
  const pools = new Map(),
    calls: string[] = [],
    paths: string[] = [];
  let headerReads = 0;
  function add(a: string, b: string, fee: number) {
    const address = "0x" + String(pools.size + 1).padStart(40, "0");
    pools.set(address.toLowerCase(), { a, b, fee });
  }
  if (!empty) {
    add(USDC, TOKEN, 3000);
    add(USDC, BASKET_WETH, 500);
    add(BASKET_WETH, TOKEN, 10000);
  }
  const provider = {
    getNetwork: async () => ({ chainId }),
    getBlock: async () => ({
      ...block,
      hash: stale && ++headerReads > 1 ? "0x" + "cd".repeat(32) : block.hash,
    }),
    call: async (tx: { data: string; blockTag: number; to: string }) => {
      assert.equal(tx.blockTag, block.number);
      const call = abi.parseTransaction(tx);
      calls.push(call!.name);
      let values;
      if (call!.name === "getPool") {
        const [a, b, fee] = call!.args;
        const match = [...pools].find(
          ([, p]) =>
            p.a.toLowerCase() === a.toLowerCase() &&
            p.b.toLowerCase() === b.toLowerCase() &&
            p.fee === Number(fee),
        );
        values = [match?.[0] ?? ZeroAddress];
      } else if (call!.name === "factory") values = [factory];
      else if (call!.name === "WETH9") values = [BASKET_WETH];
      else if (call!.name === "quoteExactOutput") {
        paths.push(call!.args[0]);
        assert.equal(call!.args[1], 100n);
        const direct = call!.args[0].length === 88;
        if (failAll || (failDirect && direct))
          throw new Error("quote reverted");
        values = [direct ? 60n : amountIn, [], [], 30000n];
      } else {
        if (unreadable) throw new Error("node unavailable");
        const pool = pools.get(tx.to.toLowerCase());
        assert(pool);
        const [a, b] = [pool.a, pool.b].sort((a, b) =>
          BigInt(a) < BigInt(b) ? -1 : 1,
        );
        values = {
          token0: [a],
          token1: [b],
          fee: [pool.fee],
          liquidity: [liquidity],
          slot0: [1n << 96n, 0, 0, 0, 0, 0, true],
        }[call!.name];
      }
      return abi.encodeFunctionResult(call!.name, values);
    },
  };
  return { provider, paths, calls };
}

test("V3 exact-output path reverses both token and fee order", () => {
  assert.equal(
    encodeV3ExactOutputPath({
      kind: "v3" as const,
      tokens: [USDC, BASKET_WETH, TOKEN],
      fees: [500, 10000],
    }),
    solidityPacked(
      ["address", "uint24", "address", "uint24", "address"],
      [TOKEN, 10000, BASKET_WETH, 500, USDC],
    ),
  );
});
test("discovery reads canonical active pools and selects the cheapest actual amount quote", async () => {
  const f = fixture();
  const discovery = accepted(await discoverV3BasketRoutes(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    TOKEN,
    block,
  ));
  assert.equal(discovery.candidates.length, 2);
  assert(
    discovery.candidates.every(
      (c) => c.spotRatio.numerator === c.spotRatio.denominator,
    ),
  );
  const result = await quoteV3BasketExactOutput(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    TOKEN,
    100n,
    block,
  );
  assert.equal(result.status, "available");
  assert.equal(result.amountIn, 50n);
  assert.deepEqual(result.route.fees, [500, 10000]);
  assert.equal(result.amountOut, 100n);
});
test("failed direct quote falls back to the valid WETH path", async () => {
  const f = fixture({ failDirect: true });
  const result = await quoteV3BasketExactOutput(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    TOKEN,
    100n,
    block,
  );
  assert.equal(result.status, "available");
  assert.equal(result.route.tokens.length, 3);
  assert(
    result.issues.some((i: { code: string }) => i.code === "QUOTE_FAILED"),
  );
});
test("failed quotes and absent pools produce explicit unavailable results", async () => {
  const a = await quoteV3BasketExactOutput(
    testDouble<import("ethers").AbstractProvider>(
      fixture({ failAll: true }).provider,
    ),
    TOKEN,
    100n,
    block,
  );
  assert.equal(a.status, "unavailable");
  assert.equal(
    a.issues.filter((i: { code: string }) => i.code === "QUOTE_FAILED").length,
    2,
  );
  const b = await quoteV3BasketExactOutput(
    testDouble<import("ethers").AbstractProvider>(
      fixture({ empty: true }).provider,
    ),
    TOKEN,
    100n,
    block,
  );
  assert.equal(b.status, "unavailable");
  assert(b.issues.some((i: { code: string }) => i.code === "POOL_UNAVAILABLE"));
});
const provided = (options?: Parameters<typeof fixture>[0]) =>
  testDouble<import("ethers").AbstractProvider>(fixture(options).provider);
const refused = (code: string, message: string) => ({ kind: "error", error: { code, message } });
const blockChanged = refused("BLOCK_CHANGED", "Basket quote block changed or is unavailable.");

test("reorganized quote blocks are rejected", async () => {
  // The block is replaced while the pools, or the quotes, are being read.
  assert.deepEqual(await discoverV3BasketRoutes(provided({ stale: true }), TOKEN, block), blockChanged);
  const discovery = accepted(await discoverV3BasketRoutes(provided(), TOKEN, block));
  assert.deepEqual(await quoteV3BasketCandidates(provided({ stale: true }), discovery, 100n, block), blockChanged);
  // It was replaced before.
  const replaced = { ...block, hash: "0x" + "cd".repeat(32) };
  assert.deepEqual(await discoverV3BasketRoutes(provided(), TOKEN, replaced), blockChanged);
  assert.deepEqual(await quoteV3BasketCandidates(provided(), discovery, 100n, replaced), blockChanged);
});
test("a basket route is refused with a code before any pool or quote is read", async () => {
  const discovery = accepted(await discoverV3BasketRoutes(provided(), TOKEN, block));
  const f = fixture(), elsewhere = fixture({ chainId: 1n });
  const provider = testDouble<import("ethers").AbstractProvider>(f.provider);
  const other = testDouble<import("ethers").AbstractProvider>(elsewhere.provider);
  for (const token of [USDC, "0x0000000000000000000000000000000000000000"] as const)
    assert.deepEqual(await discoverV3BasketRoutes(provider, token, block),
      refused("UNSUPPORTED_TOKEN", "Select a non-USDC basket token."));
  for (const amount of [0n, -1n, 1n << 127n])
    assert.deepEqual(await quoteV3BasketCandidates(provider, discovery, amount, block),
      refused("AMOUNT_OUT_OF_RANGE", "Basket output amount must be positive and below the execution limit."));
  for (const invalid of [{ ...block, number: -1 }, { ...block, number: 1.5 }, { ...block, hash: "0x12" }]) {
    const expected = refused("INVALID_BLOCK", "Invalid basket quote block.");
    assert.deepEqual(await discoverV3BasketRoutes(provider, TOKEN, invalid), expected);
    assert.deepEqual(await quoteV3BasketCandidates(provider, discovery, 100n, invalid), expected);
  }
  const wrongNetwork = refused("WRONG_NETWORK", "Basket routing requires Base or its local fork.");
  assert.deepEqual(await discoverV3BasketRoutes(other, TOKEN, block), wrongNetwork);
  assert.deepEqual(await quoteV3BasketCandidates(other, discovery, 100n, block), wrongNetwork);
  assert.deepEqual([...f.calls, ...elsewhere.calls], []);

  const rewired = fixture({ factory: TOKEN });
  assert.deepEqual(
    await quoteV3BasketCandidates(testDouble<import("ethers").AbstractProvider>(rewired.provider), discovery, 100n, block),
    refused("QUOTER_MISMATCH", "Unexpected Base V3 quoter wiring."),
  );
  assert.deepEqual(rewired.paths, []);
});
test("a pool or a path that is left out keeps its reason", async () => {
  const causes = (issues: { code: string; cause?: unknown }[], code: string) =>
    issues.filter((issue) => issue.code === code).map((issue) => issue.cause);
  const drained = accepted(await discoverV3BasketRoutes(provided({ liquidity: 0n }), TOKEN, block));
  const invalid = { code: "POOL_INVALID", message: "Pool identity or active liquidity is unavailable." };
  assert.deepEqual(drained.candidates, []);
  assert.deepEqual(causes(drained.issues, "READ_FAILED"), [invalid, invalid, invalid]);
  assert.equal(causes(drained.issues, "POOL_UNAVAILABLE").length, 1);

  const silent = accepted(await discoverV3BasketRoutes(provided({ unreadable: true }), TOKEN, block));
  const unread = { code: "CALL_FAILED", cause: new Error("node unavailable") };
  assert.deepEqual(silent.candidates, []);
  assert.deepEqual(causes(silent.issues, "READ_FAILED"), [unread, unread, unread]);

  // A path that costs nothing is no quote. The dearer valid path wins.
  const free = await quoteV3BasketExactOutput(provided({ amountIn: 0n }), TOKEN, 100n, block);
  assert(free.status === "available");
  assert.equal(free.amountIn, 60n);
  assert.deepEqual(causes(free.issues, "QUOTE_FAILED"), [{ code: "QUOTE_INVALID", message: "Invalid quote result." }]);
});
test("a failed read of the block or the quoter still rejects with its own error", async () => {
  const discovery = accepted(await discoverV3BasketRoutes(provided(), TOKEN, block));
  const offline = testDouble<import("ethers").AbstractProvider>({
    ...fixture().provider, getBlock: async () => { throw new Error("node unavailable"); },
  });
  await assert.rejects(discoverV3BasketRoutes(offline, TOKEN, block), /^Error: node unavailable$/);
  await assert.rejects(quoteV3BasketCandidates(offline, discovery, 100n, block), /^Error: node unavailable$/);
  const silent = testDouble<import("ethers").AbstractProvider>({
    ...fixture().provider, call: async () => { throw new Error("node unavailable"); },
  });
  await assert.rejects(quoteV3BasketCandidates(silent, discovery, 100n, block), /^Error: node unavailable$/);
});
