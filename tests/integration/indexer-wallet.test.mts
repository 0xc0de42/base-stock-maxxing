import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JsonRpcProvider, Wallet, keccak256 } from "ethers";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { createLocalRpcQueue } from "../../scripts/demo/local-rpc.cts";
import { startWalletListener } from "../../scripts/demo/wallet-listener.cts";
import { deployWalletForkFixture } from "../../scripts/indexer/wallet-fixture.mjs";
import { host, requireOk, startLoopbackFork } from "../../scripts/indexer/local.mjs";

function origin(server: Server) {
  const bound = server.address();
  assert.ok(bound && typeof bound === "object");
  return "http://" + host + ":" + bound.port;
}

test(
  "a signed wallet submission reaches the verified, pruned loopback fork exactly once",
  { timeout: 45_000 },
  async (t) => {
    const { rpc, pin, stop } = await startLoopbackFork();
    t.after(stop);
    const root = await mkdtemp(join(tmpdir(), "wallet-fork-"));
    const queue = createLocalRpcQueue(Number(new URL(rpc).port), { readConcurrency: 2, postWriteDelayMs: 0 });
    const api = createServer();
    const servers = [api, queue.server];
    t.after(async () => {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
      await rm(root, { recursive: true, force: true });
    });
    queue.server.listen(0, host);
    await once(queue.server, "listening");
    const provider = new JsonRpcProvider(origin(queue.server), undefined, { cacheTimeout: -1, batchMaxCount: 1 });
    t.after(() => provider.destroy());
    const manifest = { ...(await deployWalletForkFixture(provider)), fork: pin };
    const runtime = requireOk(publicRuntime(pin, manifest));
    const account = Wallet.createRandom();
    await provider.send("anvil_setBalance", [account.address, "0xde0b6b3a7640000"]);
    await provider.send("anvil_mine", ["0x40"]);
    const pinFile = join(root, "fork.json");
    const deploymentFile = join(root, "indexed.json");
    const runtimeSocket = join(root, "runtime", "api.sock");
    await writeFile(pinFile, JSON.stringify(pin));
    await writeFile(deploymentFile, JSON.stringify(manifest));
    await mkdir(join(root, "runtime"), { mode: 0o750 });
    api.on("request", (req, res) => {
      assert.equal(req.url, "/api/v1/runtime");
      res.end(JSON.stringify(runtime));
    });
    api.listen(runtimeSocket);
    await once(api, "listening");
    await chmod(runtimeSocket, 0o660);
    const wallet = startWalletListener({ pin, pinFile, deploymentFile, runtimeSocket }, queue, { host, port: 0 });
    servers.unshift(wallet);
    await once(wallet, "listening", { signal: AbortSignal.timeout(5000) });
    const signed = (chainId: number) =>
      account.signTransaction({
        to: account.address,
        chainId,
        type: 2,
        gasLimit: 21_000,
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 1n,
      });
    const send = (raw: string) =>
      fetch(origin(wallet), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "eth_sendRawTransaction", params: [raw] }),
      });
    assert.equal((await send(await signed(8453))).status, 400);
    assert.equal(await provider.getTransactionCount(account.address), 0);
    const raw = await signed(31337);
    const response = await send(raw);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 5, result: keccak256(raw) });
    const receipt = await provider.waitForTransaction(keccak256(raw), 1, 5000);
    assert.equal(receipt?.status, 1);
    assert.equal(receipt?.from, account.address);
    assert.equal(await provider.getTransactionCount(account.address), 1);
  },
);
