import routerArtifact from "../../../contracts/dist/FusionQuickBuyRouter.json" with { type: "json" };
import { blockRef } from "../../helpers/block-ref.cts";
import { deploymentFixture } from "../../helpers/fixtures.cts";
import { decodedEvent } from "../../helpers/event-log.cts";
import { present } from "../../../scripts/lib/values.cts";
import { testDouble } from "../../helpers/test-double.cts";
// On a disposable branch of the seeded 31337 fork, set QUICK_BUY_TEST_FORK_PORT.
// The test snapshots and restores its local swaps and exact allowances.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import {
  Addressable,
  BlockTag,
  Contract,
  ContractRunner,
  JsonRpcProvider,
  MaxUint256,
  ZeroAddress,
  getAddress,
} from "ethers";

const require = createRequire(import.meta.url);
const compiled = buildSync({
  entryPoints: [
    new URL(
      "../../../frontend/src/fusion/live/quickBuyRoutes.ts",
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
    {} as typeof import("../../../frontend/src/fusion/live/quickBuyRoutes.ts"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  require,
  loaded,
  loaded.exports,
);
const { resolveQuickBuyRoute } = loaded.exports;
const erc20 = [
  "function balanceOf(address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
  "function allowance(address,address) view returns(uint256)",
];

test("Quick Buy rejects unexpected router code before resolving a route or asking for an approval", async () => {
  const manifest = deploymentFixture({
    settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    quickBuyRouter: getAddress(ZeroAddress),
  });
  const resolve = (code: string) =>
    resolveQuickBuyRoute(
      testDouble<import("ethers").AbstractProvider>({
        getCode: async () => code,
        getNetwork: async () => ({ chainId: 1n }),
      }),
      manifest,
      getAddress(ZeroAddress),
      getAddress(ZeroAddress),
      1000000n,
      { number: 1, hash: "0x01", timestamp: 0 },
    );

  // Only the reviewed runtime should reach the next guard on this wrong network.
  const code = routerArtifact.deployedBytecode;
  await assert.rejects(resolve(code), /Network mismatch/);
  await assert.rejects(resolve("0x6000"), /bytecode/);
  const changedMetadata = code.slice(0, -32) + (code.at(-32) === "0" ? "1" : "0") + code.slice(-31);
  await assert.rejects(resolve(changedMetadata), /bytecode/);
});

async function firstPortfolioToken(
  provider: JsonRpcProvider | ContractRunner | null | undefined,
  manifest: {
    contracts: { factory: string | Addressable };
    deploymentBlock: BlockTag | undefined;
  },
) {
  const factory = new Contract(
    manifest.contracts.factory,
    require("../../../frontend/src/fusion/live/abis/FusionFactory.json"),
    provider,
  );
  const events = await factory.queryFilter(
    factory.filters.PortfolioLaunched(),
    manifest.deploymentBlock,
  );
  assert.ok(
    events.length,
    "seed the local Fusion factory with a portfolio before running fork tests",
  );
  return decodedEvent(events[0]).args.token;
}

const port = process.env.QUICK_BUY_TEST_FORK_PORT;
test(
  "registered Fusion, V5, V4 and legacy routes quote before approval and settle the measured net fill",
  { skip: !port },
  async () => {
    assert.match(present(port), /^\d{1,5}$/);
    const provider = new JsonRpcProvider(
      "http://127.0.0.1:" + port,
      undefined,
      { cacheTimeout: -1, pollingInterval: 100 },
    );
    let snapshot;
    try {
      assert.equal((await provider.getNetwork()).chainId, 31337n);
      assert.ok(await provider.send("anvil_nodeInfo", []));
      snapshot = await provider.send("evm_snapshot", []);
      const manifest = JSON.parse(
        await readFile(
          process.env.QUICK_BUY_TEST_MANIFEST ||
            new URL(
              "../../../frontend/config/deployment.json",
              import.meta.url,
            ),
          "utf8",
        ),
      );
      const signer = await provider.getSigner(2);
      const usdc = new Contract(manifest.settlementToken, erc20, signer);
      const spender = manifest.quickBuyRouter;
      assert.ok(
        spender,
        "configure the compiled Quick Buy router in the seeded local manifest",
      );
      const amount = 1000000n;
      const router = new Contract(
        spender,
        routerArtifact.abi,
        signer,
      );
      const samples = [
        ["Clanker v4", "0x2730260DafDce37038AF9BEAdfC4Ed1f5e54f166"],
        ["Clanker v2", "0x3627291630Aa85E40d4FCd4C5018cd9685f96C1b"],
        ["Clanker v5", "0xf002d2E7b0b85b741F8beF97844e9Af019f6CccC"],
        ["Fusion", await firstPortfolioToken(provider, manifest)],
      ];
      for (const [venue, token] of samples) {
        const before = await usdc.balanceOf(signer.address);
        const output = new Contract(token, erc20, provider);
        const held = await output.balanceOf(signer.address);
        if ((await usdc.allowance(signer.address, spender)) > 0n)
          await (await usdc.approve(spender, 0)).wait();
        const block = await provider.getBlock("latest");
        const route = await resolveQuickBuyRoute(
          provider,
          manifest,
          getAddress(token),
          getAddress(signer.address),
          amount,
          blockRef(block),
        );
        assert.ok(route.label.includes(venue), route.label);
        assert.ok(route.expectedOut > 0n);
        const tx = route.buildTransaction(
          (route.expectedOut * 99n) / 100n,
          block!.timestamp + 900,
        );
        await assert.rejects(provider.call({ ...tx, from: signer.address }));
        await (await usdc.approve(spender, amount)).wait();
        const [path, input, , deadline] = router.interface.decodeFunctionData(
          "buy",
          tx.data,
        );
        const impossible = router.interface.encodeFunctionData("buy", [
          path,
          input,
          MaxUint256,
          deadline,
        ]);
        await assert.rejects(
          provider.call({ ...tx, from: signer.address, data: impossible }),
        );
        const receipt = await (await signer.sendTransaction(tx)).wait();
        const fill = receipt!.logs
          .filter((log) => log.address.toLowerCase() === spender.toLowerCase())
          .map((log) => router.interface.parseLog(log))
          .find((log) => log?.name === "QuickBuy");
        assert.equal(fill!.args.buyer, signer.address);
        assert.equal(fill!.args.token.toLowerCase(), token.toLowerCase());
        assert.equal(fill!.args.amountIn, amount);
        assert.equal(
          fill!.args.received,
          (await output.balanceOf(signer.address)) - held,
        );
        assert.ok(fill!.args.received >= (route.expectedOut * 99n) / 100n);
        assert.equal(before - (await usdc.balanceOf(signer.address)), amount);
        assert.equal(await usdc.allowance(signer.address, spender), 0n);
        console.log(route.label, receipt!.hash, String(fill!.args.received));
      }
    } finally {
      if (snapshot) await provider.send("evm_revert", [snapshot]);
      provider.destroy();
    }
  },
);

test("registered vault issuance selects its vault without a secondary router and signs both limits", async () => {
  const vault = "0x0000000000000000000000000000000000000001";
  const backend = {
    quoteNativeDeposit: async () => ({ vault, shares: 1000n, decimals: 18 }),
  };
  const route = await resolveQuickBuyRoute(
    testDouble<import("ethers").AbstractProvider>({}),
    deploymentFixture(),
    getAddress(ZeroAddress),
    getAddress(ZeroAddress),
    100_000000n,
    { number: 1, hash: "0x01", timestamp: 100 },
    [],
    testDouble<
      import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
    >(backend),
  );
  assert.equal(route.kind, "issuance");
  assert.equal(route.spender, vault);
  const iface = new (await import("ethers")).Interface([
    "function depositQuote(uint256,uint256,uint256) returns(uint256)",
  ]);
  const tx = route.buildTransaction(990n, 220);
  assert.deepEqual(
    Array.from(iface.decodeFunctionData("depositQuote", tx.data)),
    [990n, 100_000000n, 220n],
  );
  assert.equal(tx.to, vault);
  assert.equal(tx.value, 0n);
  assert.throws(() => route.buildTransaction(1001n, 220), /minimum/);
  assert.throws(() => route.buildTransaction(990n, 100), /deadline/);
});

test("an unavailable registered issuance cannot silently fall back to selling pool shares", async () => {
  const backend = {
    quoteNativeDeposit: async () => {
      throw new Error("No issuance inventory");
    },
  };
  await assert.rejects(
    resolveQuickBuyRoute(
      testDouble<import("ethers").AbstractProvider>({}),
      deploymentFixture(),
      getAddress(ZeroAddress),
      getAddress(ZeroAddress),
      100n,
      { number: 1, hash: "0x01", timestamp: 100 },
      [],
      testDouble<
        import("../../../frontend/src/fusion/live/backend.ts").LiveBackend
      >(backend),
    ),
    /No issuance inventory/,
  );
});
