import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:https";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Contract, ContractFactory, JsonRpcProvider } from "ethers";
import { z } from "zod";
import { multicall3 } from "../../packages/indexer/reader/verification.js";
import { earliestDeploymentBlock } from "../../packages/indexer/src/base/events.js";
import { deployWalletForkFixture } from "../../scripts/indexer/wallet-fixture.mjs";
import { until } from "../../scripts/indexer/local.mjs";

const host = "127.0.0.1";
const upstream = "http://127.0.0.1:19565";
const stage = process.env.APP_ENV === "stage";
const origin = stage ? "https://127.0.0.1:19566" : upstream;

async function boot() {
  const state = "/demo/fixture-upstream.json";
  const resume = existsSync("/demo/fork.json");
  assert.equal(resume, existsSync(state));
  const base = spawn(
    "anvil",
    [
      "--silent",
      "--host",
      host,
      "--port",
      "19565",
      "--state",
      state,
      "--chain-id",
      "8453",
      "--number",
      String(earliestDeploymentBlock - 5),
    ],
    { stdio: "inherit", env: { PATH: process.env.PATH, HOME: "/tmp" } },
  );
  await until("synthetic upstream", async () => {
    assert.equal(base.exitCode, null);
    try {
      const r = await fetch(upstream, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      return r.ok;
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
      return false;
    }
  });
  const rpc = new JsonRpcProvider(upstream, undefined, { cacheTimeout: -1 });
  assert.equal((await rpc.getNetwork()).chainId, 8453n);
  if (!resume) {
    // Test USDC decimals at the synthetic fork pin.
    await rpc.send("anvil_setCode", ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x600660005260206000f3"]);
    await rpc.send("anvil_mine", ["0x7"]);
  }
  const head = await rpc.getBlock("latest");
  assert.ok(head?.hash);
  const pin = { chainId: 8453, blockNumber: head.number, blockHash: head.hash };
  if (resume) assert.deepEqual(JSON.parse(await readFile("/demo/fork.json", "utf8")), pin);
  else await writeFile("/demo/fork.json", JSON.stringify(pin), { flag: "wx" });
  rpc.destroy();
  if (stage) {
    const tls = createServer(
      { key: await readFile("/fixture.key"), cert: await readFile("/fixture.pem") },
      async (req, res) => {
        const buffers: Buffer[] = [];
        for await (const chunk of req) buffers.push(chunk);
        const response = await fetch(upstream, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: Buffer.concat(buffers),
        });
        res
          .writeHead(response.status, { "content-type": "application/json" })
          .end(Buffer.from(await response.arrayBuffer()));
      },
    ).listen(19566, host);
    await once(tls, "listening");
  }
  const runtime = spawn(process.execPath, ["/app/scripts/demo/runtime.cts", "anvil", "--indexed-fork"], {
    stdio: "inherit",
    env: { ...process.env, BASE_FORK_UPSTREAM_RPC_URL: origin },
  });
  process.once("SIGTERM", () => runtime.kill("SIGTERM"));
  const [status] = await once(runtime, "exit");
  const done = once(base, "exit");
  base.kill("SIGTERM");
  await done;
  process.exit(status ?? 1);
}

async function seed() {
  const rpc = new JsonRpcProvider("http://127.0.0.1:8545", undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  const require = createRequire(import.meta.url);
  const constants: unknown = require(join(dirname(require.resolve("viem")), "constants/contracts.js"));
  const { multicall3Bytecode } = z.object({ multicall3Bytecode: z.string() }).parse(constants);
  const contract = await new ContractFactory([], multicall3Bytecode, await rpc.getSigner(0)).deploy();
  await contract.waitForDeployment();
  await rpc.send("anvil_setCode", [multicall3, await rpc.getCode(await contract.getAddress())]);
  const fork: unknown = JSON.parse(await readFile("/demo/fork.json", "utf8"));
  const deployment = await deployWalletForkFixture(rpc);
  const account = await rpc.getSigner(0);
  const usdc = new Contract(
    deployment.settlementToken,
    ["function mint(address,uint256)", "function approve(address,uint256)"],
    account,
  );
  await (await usdc.mint(account.address, 10_000_000n)).wait();
  await (await usdc.approve(deployment.preview, 10_000_000n)).wait();
  await writeFile("/demo/indexed.json", JSON.stringify({ ...deployment, fork }), { flag: "wx" });
  await rpc.send("anvil_mine", ["0x100", "0x2"]);
  rpc.destroy();
  console.log("Seeded disposable V5 fork");
}

// Use the isolated Caddy CA and the public host names to exercise both TLS
// routes inside the fixture network, without exposing a port on the host.
// The application's health route also proves its credential for the private API.
async function checkIngress(ca: string) {
  assert.ok(stage);
  for (const [role, host, path] of [
    ["rpc", "rpc-stage.example.com", "/"],
    ["config", "stage.example.com", "/api/config"],
    ["health", "stage.example.com", "/api/v1/health"],
  ]) {
    const wallet = role === "rpc";
    const message = { id: 1, jsonrpc: "2.0", method: "eth_chainId", params: [] };
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request(
        {
          host: "ingress",
          servername: host,
          ca,
          method: wallet ? "POST" : "GET",
          headers: { host, "content-type": "application/json" },
          path,
          signal: AbortSignal.timeout(15_000),
        },
        resolve,
      );
      req.once("error", reject);
      req.end(wallet ? JSON.stringify(message) : undefined);
    });
    let body = "";
    for await (const chunk of response) body += chunk;
    assert.equal(response.statusCode, 200);
    if (wallet) z.object({ result: z.literal("0x7a69") }).parse(JSON.parse(body));
    if (role === "config") z.object({ configured: z.literal(true) }).parse(JSON.parse(body));
    if (role === "health") z.object({ status: z.literal("ok") }).parse(JSON.parse(body));
    console.log(role, response.statusCode);
  }
}

assert.equal(process.env.FUSION_STACK_FIXTURE, "isolated");
process.chdir("/app");
if (process.argv[2] === "boot") await boot();
else if (process.argv[2] === "seed") await seed();
else if (process.argv[2] === "ingress") await checkIngress(process.argv[3]);
else throw new Error("Invalid fixture command");
