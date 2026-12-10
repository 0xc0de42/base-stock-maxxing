import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { AbiCoder, id, Interface, toBeHex, ZeroAddress } from "ethers";

const require = createRequire(import.meta.url);
const built = await build({ entryPoints: [new URL("../../../frontend/src/fusion/live/marketStats.ts", import.meta.url).pathname],
  bundle: true, platform: "node", format: "cjs", external: ["ethers"], write: false });
const loaded = { exports: {} };
Function("require", "module", "exports", built.outputFiles[0].text)(require, loaded, loaded.exports);
const { readMarketStats } = loaded.exports;
const token = toBeHex(5, 20), usdc = toBeHex(10, 20), manager = toBeHex(15, 20);
const state = new Interface(["function extsload(bytes32[]) view returns(bytes32[])"]);

function fixture(chainId, options = {}) {
  const block = number => ({ number, timestamp: 1000 + number, hash: id(String(number)) });
  const provider = {
    getBlock: async number => {
      if (options.missingStart && number === 10) throw Error("Historical block unavailable");
      return options.reorg && number === 20 ? { ...block(20), hash: id("other") } : block(number);
    },
    getLogs: async filter => {
      assert.equal(filter.address, manager);
      assert.equal(filter.fromBlock, 11);
      assert.equal(filter.toBlock, 20);
      if (options.missingLogs) throw Error("log history unavailable");
      return [{ data: AbiCoder.defaultAbiCoder().encode(["int128", "int128"], [-3_000_000n, 8_000_000n]) }];
    },
    call: async ({ to, blockTag }) => {
      assert.equal(to.toLowerCase(), manager);
      const sqrt = (blockTag === 20 ? 2n : 1n) << 96n;
      return state.encodeFunctionResult("extsload", [[toBeHex(sqrt, 32), toBeHex(1000, 32)]]);
    },
  };
  const backend = { manifest: { chainId, deploymentBlock: 10, native: { poolManager: manager } }, provider };
  const snapshot = { block: block(20), quote: { address: usdc, decimals: 6 }, markets: [{
    token: { address: token, decimals: 6 }, maxSupply: 100_000_000n,
    pool: { currency0: token, currency1: usdc, fee: 500, tickSpacing: 10, hooks: ZeroAddress },
  }] };
  return () => readMarketStats(backend, snapshot, token);
}

for (const chainId of [31337, 8453]) {
  test(`block-pinned price, supply value and signed swap volume on chain ${chainId}`, async () => {
    const stats = await fixture(chainId)();
    assert.equal(stats.price, 4);
    assert.equal(stats.supplyValue, 400);
    assert.equal(stats.volume, 12);
    assert.equal(stats.change, 300);
    assert.deepEqual(stats.changes, [null, null, null, null]);
    assert.equal(stats.blockHash, id("20"));
  });
}

test("missing volume history preserves the price, and a changed block invalidates the result", async () => {
  const stats = await fixture(31337, { missingLogs: true })();
  assert.equal(stats.volume, undefined);
  assert.equal(stats.price, 4);
  await assert.rejects(fixture(31337, { reorg: true })(), /snapshot changed/);
});

test("the same snapshot can recover volume when its window's first block becomes available", async () => {
  const options = { missingStart: true };
  const read = fixture(31337, options);
  const partial = await read();
  assert.equal(partial.price, 4);
  assert.equal(partial.volume, undefined);
  options.missingStart = false;
  const recovered = await read();
  assert.equal(recovered.blockHash, partial.blockHash);
  assert.equal(recovered.volume, 12);
});
