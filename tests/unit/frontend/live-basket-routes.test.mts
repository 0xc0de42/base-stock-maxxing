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
  quoteV3BasketExactOutput,
  encodeV3ExactOutputPath,
  BASKET_WETH,
} = loaded.exports;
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
    getNetwork: async () => ({ chainId: 31337n }),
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
      } else if (call!.name === "factory") values = [FACTORY];
      else if (call!.name === "WETH9") values = [BASKET_WETH];
      else if (call!.name === "quoteExactOutput") {
        paths.push(call!.args[0]);
        assert.equal(call!.args[1], 100n);
        const direct = call!.args[0].length === 88;
        if (failAll || (failDirect && direct))
          throw new Error("quote reverted");
        values = [direct ? 60n : 50n, [], [], 30000n];
      } else {
        const pool = pools.get(tx.to.toLowerCase());
        assert(pool);
        const [a, b] = [pool.a, pool.b].sort((a, b) =>
          BigInt(a) < BigInt(b) ? -1 : 1,
        );
        values = {
          token0: [a],
          token1: [b],
          fee: [pool.fee],
          liquidity: [1000n],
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
  const discovery = await discoverV3BasketRoutes(
    testDouble<import("ethers").AbstractProvider>(f.provider),
    TOKEN,
    block,
  );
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
test("reorganized quote blocks are rejected", async () => {
  await assert.rejects(
    quoteV3BasketExactOutput(
      testDouble<import("ethers").AbstractProvider>(
        fixture({ stale: true }).provider,
      ),
      TOKEN,
      100n,
      block,
    ),
    /block changed/,
  );
});
test("invalid requested amounts stop before network reads", async () => {
  for (const amount of [0n, -1n, 1n << 127n])
    await assert.rejects(
      quoteV3BasketExactOutput(
        testDouble<import("ethers").AbstractProvider>({}),
        TOKEN,
        amount,
        block,
      ),
      /output amount/,
    );
  assert.throws(
    () =>
      encodeV3ExactOutputPath({
        kind: "v3" as const,
        tokens: [USDC, TOKEN, USDC],
        fees: [500, 10000],
      }),
    /Invalid/,
  );
});
