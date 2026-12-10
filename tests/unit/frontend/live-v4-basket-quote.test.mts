import {
  recordValue,
  stringValue,
  arrayValue,
} from "../../helpers/assert-values.cts";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { Interface, ZeroAddress } from "ethers";
const dir = await mkdtemp(join(process.cwd(), ".v4-basket-test-"));
after(() => rm(dir, { recursive: true, force: true }));
const file = join(dir, "quote.mjs");
await build({
  entryPoints: ["src/fusion/live/v4BasketQuote.ts"],
  outfile: file,
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
});
const api = await import(pathToFileURL(file).href),
  abi = new Interface(api.V4_BASKET_QUOTER_ABI);
const address = (n: { toString: (arg0: number) => string }) =>
  "0x" + n.toString(16).padStart(40, "0");
const [input, bridge, output] = [1, 2, 3].map(address);
const manager = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
const pools = [
  [input, bridge],
  [bridge, output],
].map(([currency0, currency1], i) => ({
  currency0,
  currency1,
  fee: 500 + i,
  tickSpacing: 10,
  hooks: ZeroAddress,
}));
const block = { number: 77, hash: "0x" + "ab".repeat(32), timestamp: 1 };
function fixture() {
  const state: {
    reorg: boolean;
    wrongManager: boolean;
    fail: boolean;
    calls: Array<unknown>;
    provider?: {
      getNetwork: () => Promise<{ chainId: bigint }>;
      getBlock: () => Promise<{ hash: string }>;
      call: (tx: unknown) => Promise<string>;
    };
  } = { reorg: false, wrongManager: false, fail: false, calls: [] };
  state.provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async () => ({ hash: state.reorg ? "other" : block.hash }),
    call: async (tx) => {
      assert.equal(recordValue(tx).blockTag, 77);
      assert.equal(
        stringValue(recordValue(tx).to).toLowerCase(),
        api.BASE_V4_QUOTER,
      );
      const call = abi.parseTransaction({
        data: stringValue(recordValue(tx).data),
      });
      if (call!.name === "poolManager")
        return abi.encodeFunctionResult(call!.name, [
          state.wrongManager ? input : manager,
        ]);
      state.calls.push(call!.args[0]);
      if (state.fail) throw Error("pool cannot fill");
      return abi.encodeFunctionResult(call!.name, [1234567n, 45000n]);
    },
  };
  return state;
}
test("V4 exact-output quotes encode all pool inputs in forward path order and include execution cost", async () => {
  const f = fixture();
  assert.equal(
    await api.quoteV4BasketExactOutput(
      f.provider,
      input,
      output,
      pools,
      900n,
      block,
    ),
    1234567n,
  );
  assert.equal(
    stringValue(recordValue(f.calls[0]).exactCurrency).toLowerCase(),
    output,
  );
  assert.equal(recordValue(f.calls[0]).exactAmount, 900n);
  assert.deepEqual(
    Array.from(arrayValue(recordValue(f.calls[0]).path), (p) =>
      stringValue(recordValue(p).intermediateCurrency).toLowerCase(),
    ),
    [input, bridge],
  );
  assert.deepEqual(
    Array.from(
      arrayValue(recordValue(f.calls[0]).path),
      (p) => recordValue(p).fee,
    ),
    [500n, 501n],
  );
});
test("V4 quotes fail closed for pool errors, disconnected routes, manager mismatch and replaced blocks", async () => {
  for (const patch of [
    { reorg: true },
    { wrongManager: true },
    { fail: true },
  ] as Partial<ReturnType<typeof fixture>>[]) {
    const f = Object.assign(fixture(), patch);
    await assert.rejects(
      api.quoteV4BasketExactOutput(
        f.provider,
        input,
        output,
        pools,
        900n,
        block,
      ),
    );
  }
  const f = fixture();
  await assert.rejects(
    api.quoteV4BasketExactOutput(
      f.provider,
      input,
      output,
      [pools[1]],
      900n,
      block,
    ),
    /Disconnected/,
  );
  assert.equal(f.calls.length, 0);
});
