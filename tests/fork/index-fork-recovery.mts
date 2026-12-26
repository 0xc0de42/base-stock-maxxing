import { present } from "../../scripts/lib/values.cts";
// Local integration test; all writes go to a temporary clone of the app's fork.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { frontend } from "../helpers/paths.cts";
import { BrowserProvider, Contract, JsonRpcProvider } from "ethers";
const config = await (
  await fetch(
    new URL("/api/config", process.env.FRONTEND_URL || "http://127.0.0.1:3228"),
  )
).json();
assert.equal(config.manifest.chainId, 31337);
assert.equal(new URL(config.localWalletRpc).hostname, "127.0.0.1");
const upstream = new JsonRpcProvider(config.localWalletRpc);
const account = (await upstream.send("eth_accounts", []))[2];
upstream.destroy();
const server = createServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");
const port = address.port;
await new Promise((resolve) => server.close(resolve));
const node = spawn(
  "anvil",
  [
    "--silent",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--chain-id",
    "31337",
    "--fork-url",
    config.localWalletRpc,
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
let failure;
node.on("error", (e) => {
  failure = e;
});
node.stderr.on("data", (data) => {
  failure = new Error(String(data));
});
const endpoint = `http://127.0.0.1:${port}`;
const app = new JsonRpcProvider(endpoint, undefined, {
  cacheTimeout: -1,
  pollingInterval: 100,
});
const wallet = new BrowserProvider(
  { request: ({ method, params }) => app.send(method, params ?? []) },
  "any",
  { cacheTimeout: -1, pollingInterval: 100 },
);
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (node.exitCode !== null || failure)
      throw failure || Error("Anvil exited");
    try {
      const r = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_chainId",
          params: [],
        }),
      });
      ready = (await r.json()).result === "0x7a69";
    } catch {}
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(ready, "Isolated fork did not start");
  await app.send("anvil_impersonateAccount", [account]);
  await app.send("anvil_setBalance", [account, "0x56bc75e2d63100000"]);
  const compiled = await build({
    absWorkingDir: frontend,
    entryPoints: ["src/fusion/index/client.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    write: false,
  });
  // esbuild executes this same module; retain its exported TypeScript surface.
  const mod = {
    exports: {} as typeof import("../../frontend/src/fusion/index/client.ts"),
  };
  Function(
    "require",
    "module",
    "exports",
    compiled.outputFiles[0].text,
  )(createRequire(import.meta.url), mod, mod.exports);
  const client = new mod.exports.IndexClient(config.manifest, app);
  const signer = await wallet.getSigner(account);
  const noice = "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69",
    test = "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC";
  const usdc = new Contract(
    config.manifest.settlementToken,
    [
      "function approve(address,uint256) returns(bool)",
      "function balanceOf(address) view returns(uint256)",
    ],
    signer,
  );
  for (const picks of [
    [{ address: noice, weight: "100" }],
    [
      { address: noice, weight: "50" },
      { address: test, weight: "50" },
    ],
  ]) {
    await (await usdc.approve(config.manifest.contracts.factory, 0)).wait();
    const before = await usdc.balanceOf(account);
    const q = await client.prepareCreate(account, {
      name: "BTC",
      symbol: "BTC",
      description: "",
      budgetUsdc: "850",
      slippagePercent: "1",
      picks,
    });
    const progress: string[] = [];
    const receipt = await client.execute({ q, signer, progress: (message) =>
      progress.push(message), }
    );
    assert.equal(receipt.status, 1);
    assert(progress.some((s) => s.startsWith("Approve")));
    assert(progress.some((s) => s.startsWith("Simulating")));
    const shares = await new Contract(
      present(q.predictedVault),
      ["function balanceOf(address) view returns(uint256)"],
      app,
    ).balanceOf(account);
    const spent = before - (await usdc.balanceOf(account));
    assert(spent > 0n && spent <= 850000000n);
    assert.equal(shares, spent * 10n ** 12n);
    console.log(
      JSON.stringify({
        basket: picks.length === 1 ? "NOICE 100%" : "NOICE/TEST 50/50",
        maxUsdc: "850",
        slippage: "1%",
        spent: String(spent),
        shares: String(shares),
        transaction: receipt.hash,
        status: "passed",
      }),
    );
  }
} finally {
  app.destroy();
  wallet.destroy();
  node.kill();
}
