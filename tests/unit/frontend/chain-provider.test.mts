import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { JsonRpcProvider } from "ethers";
import { createChainProvider } from "../../../frontend/src/net/chainProvider.ts";

type Call = { id: number; method: string; params: unknown[] };
type Received = { method?: string; url?: string; calls: Call[] };
const account = "0x" + "11".repeat(20);

/** The app's own server on a local port, for a node on `chainId`. It keeps every request it gets. */
async function app(t: TestContext) {
  const node = { chainId: 31337 };
  const requests: Received[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body: Call | Call[] = JSON.parse(Buffer.concat(chunks).toString());
    const calls = [body].flat();
    requests.push({ method: request.method, url: request.url, calls });
    const answers = calls.map(({ id, method }) => ({
      jsonrpc: "2.0", id, result: "0x" + (method === "eth_chainId" ? node.chainId : 7).toString(16),
    }));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(Array.isArray(body) ? answers : answers[0]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const provider: JsonRpcProvider = createChainProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  t.after(() => {
    if (!provider.destroyed) provider.destroy();
    server.closeAllConnections();
    server.close();
  });
  const reads = (method: string) => requests.map(({ calls }) => calls.filter((call) => call.method === method).length);
  return { node, provider, requests, reads };
}

test("the page's chain reads go to its own server, at most 50 in one request", async (t) => {
  const { provider, requests, reads } = await app(t);
  await provider.getNetwork();
  requests.length = 0;
  await Promise.all(Array.from({ length: 120 }, (_, index) => provider.send("eth_getStorageAt", [account, index])));
  assert(requests.every(({ method, url }) => method === "POST" && url === "/api/rpc"));
  // The provider's own question about the chain counts too.
  assert.equal(Math.max(...requests.map(({ calls }) => calls.length)), 50);
  assert.equal(reads("eth_getStorageAt").reduce((sum, count) => sum + count, 0), 120, "each read is sent once");
});

test("the same chain read is asked again, so a balance is never an earlier answer", async (t) => {
  const { provider, reads } = await app(t);
  assert.equal(await provider.getBalance(account), 7n);
  assert.equal(await provider.getBalance(account), 7n);
  assert.equal(reads("eth_getBalance").reduce((sum, count) => sum + count, 0), 2);
});

test("the node says which chain it is on, and a node that changes chains is refused", async (t) => {
  const { node, provider } = await app(t);
  assert.equal((await provider.getNetwork()).chainId, 31337n);
  node.chainId = 8453;
  await assert.rejects(provider.getNetwork(), { code: "NETWORK_ERROR" });
});

test("a destroyed provider reads nothing more", async (t) => {
  const { provider, requests } = await app(t);
  await provider.getNetwork();
  requests.length = 0;
  provider.destroy();
  await assert.rejects(provider.send("eth_blockNumber", []), { code: "UNSUPPORTED_OPERATION" });
  assert.equal(requests.length, 0);
});
