import test, { after } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Interface, ZeroAddress } from "ethers";
import scope from "../../../frontend/config/base-usdt-route.json" with { type: "json" };

const dir = await mkdtemp(join(process.cwd(), ".usdt-test-"));
after(() => rm(dir, { recursive: true, force: true }));
await build({
  entryPoints: ["src/fusion/live/usdt.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  outfile: join(dir, "usdt.mjs"),
});
const { verifyUsdtRoute, usdtInterface } = await import(
  pathToFileURL(join(dir, "usdt.mjs")).href
);
const manifest = {
  contracts: { factory: "0x0000000000000000000000000000000000000001" },
  settlementToken: scope.usdc,
  usdtRouter: "0x0000000000000000000000000000000000000002",
};

function providerWith(
  change: {
    contract?: (string | number) | string;
    getter?: (string | number) | string;
    value?: (string | number) | number;
  } = {},
) {
  const answers = {
    [manifest.usdtRouter]: [
      usdtInterface,
      {
        factory: manifest.contracts.factory,
        USDT: scope.usdt,
        USDC: scope.usdc,
        POOL: scope.pool,
        FEE: scope.fee,
        SWAP_ROUTER: scope.swapRouter,
      },
    ],
    [scope.swapRouter]: [
      new Interface(["function factory() view returns(address)"]),
      { factory: scope.v3Factory },
    ],
    [scope.v3Factory]: [
      new Interface([
        "function getPool(address,address,uint24) view returns(address)",
      ]),
      { getPool: scope.pool },
    ],
    [scope.pool]: [
      new Interface([
        "function token0() view returns(address)",
        "function token1() view returns(address)",
        "function fee() view returns(uint24)",
        "function liquidity() view returns(uint128)",
      ]),
      { token0: scope.usdc, token1: scope.usdt, fee: scope.fee, liquidity: 1n },
    ],
  };
  return {
    call: async ({
      to,
      data,
      blockTag,
    }: {
      to: string;
      data: string;
      blockTag: number;
    }) => {
      assert.equal(blockTag, 42);
      const [iface, values] = answers[to];
      const { name, args } = iface.parseTransaction({ data });
      if (name === "getPool")
        assert.deepEqual(
          [...args],
          [scope.usdt, scope.usdc, BigInt(scope.fee)],
        );
      const value =
        to === change.contract && name === change.getter
          ? change.value
          : values[name];
      return iface.encodeFunctionResult(name, [value]);
    },
  };
}

test("USDT uses the scoped router and canonical pool at one block", async () => {
  assert.deepEqual(await verifyUsdtRoute(providerWith(), manifest, 42), {
    router: manifest.usdtRouter,
    usdt: scope.usdt,
  });
  await assert.rejects(
    verifyUsdtRoute({}, { ...manifest, usdtRouter: undefined }, 42),
    /no reviewed/,
  );
  await assert.rejects(
    verifyUsdtRoute({}, { ...manifest, settlementToken: scope.usdt }, 42),
    /USDC settlement/,
  );
  for (const [contract, getter, value] of [
    [manifest.usdtRouter, "factory", ZeroAddress],
    [manifest.usdtRouter, "USDT", scope.usdc],
    [manifest.usdtRouter, "USDC", scope.usdt],
    [manifest.usdtRouter, "POOL", ZeroAddress],
    [manifest.usdtRouter, "FEE", 3000],
    [manifest.usdtRouter, "SWAP_ROUTER", ZeroAddress],
    [scope.swapRouter, "factory", ZeroAddress],
    [scope.v3Factory, "getPool", ZeroAddress],
    [scope.pool, "token0", scope.usdt],
    [scope.pool, "token1", scope.usdc],
    [scope.pool, "fee", 3000],
  ]) {
    await assert.rejects(
      verifyUsdtRoute(providerWith({ contract, getter, value }), manifest, 42),
      /reviewed Base route/,
    );
  }
  await assert.rejects(
    verifyUsdtRoute(
      providerWith({ contract: scope.pool, getter: "liquidity", value: 0 }),
      manifest,
      42,
    ),
    /no active liquidity/,
  );
});
