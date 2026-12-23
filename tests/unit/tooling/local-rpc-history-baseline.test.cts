import assert = require("node:assert/strict");
import http = require("node:http");
import test = require("node:test");
import { once } from "node:events";
import { createLocalRpcServer } from "../../../scripts/demo/local-rpc.cts";

async function listen(t: test.TestContext, server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

// The proxy does not route by block height: every read, including history
// below the fork pin, reaches Anvil unchanged. Historical indexer traffic must
// be bounded by the indexer itself, not by this listener.
test("baseline: historical indexer requests all reach the Anvil listener", { timeout: 5000 }, async t => {
  const received: unknown[] = [];
  const port = await listen(t, http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  }));
  const proxy = createLocalRpcServer(port, { postWriteDelayMs: 0, readConcurrency: 1 });
  const url = "http://127.0.0.1:" + await listen(t, proxy);
  const pin = 73277761;
  const hex = (n: number) => "0x" + n.toString(16);
  const call = (id: number, method: string, params: unknown[]) => ({ jsonrpc: "2.0", id, method, params });
  const hash = "0x" + "a".repeat(64);
  const calls = [
    call(1, "eth_chainId", []),
    call(2, "eth_getBlockByNumber", ["latest", false]),
    call(3, "eth_getBlockByNumber", [hex(pin - 1000), false]),
    call(4, "eth_getLogs", [{ fromBlock: hex(pin - 1000), toBlock: hex(pin) }]),
    call(5, "eth_getBlockReceipts", [hex(pin - 1)]),
    call(6, "eth_getBlockByNumber", [hex(pin), false]),
    call(7, "eth_getBlockByNumber", [hex(pin + 1), false]),
    [call(8, "eth_getTransactionReceipt", [hash]), call(9, "eth_getTransactionReceipt", ["0x" + "b".repeat(64)])],
    [call(10, "eth_getBlockByNumber", [hex(pin - 2), false]), call(11, "eth_getBlockByNumber", [hex(pin - 3), false])],
    [call(12, "eth_call", [{ to: "0x" + "1".repeat(40), data: "0x06fdde03" }, hex(pin - 1)]),
      call(13, "eth_call", [{ to: "0x" + "1".repeat(40), data: "0x95d89b41" }, hex(pin - 1)])],
  ];
  for (const payload of calls) {
    const response = await fetch(url, { method: "POST", body: JSON.stringify(payload) });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.deepEqual(received, calls);
});
