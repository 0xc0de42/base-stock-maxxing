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

// Characterization of the existing proxy, not the desired routing contract.
// Replace this expectation with archive isolation when Phase 1 adds routing.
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

test("historical numeric headers and receipts bypass Anvil", { timeout: 5000 }, async t => {
  const local: number[] = [], remote: number[] = [];
  const mock = (seen: number[]) => http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const call = JSON.parse(body);
    seen.push(call.id);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: null }));
  });
  const localPort = await listen(t, mock(local));
  const archivePort = await listen(t, mock(remote));
  const port = await listen(t, createLocalRpcServer(localPort, { postWriteDelayMs: 0, readConcurrency: 1 },
    { url: "http://127.0.0.1:" + archivePort, pin: 100 }));
  const call = (id: number, method: string, block: string) => ({ jsonrpc: "2.0", id, method, params: [block, false] });
  const payload = [call(1, "eth_getBlockByNumber", "0x63"), call(2, "eth_getBlockByNumber", "0x64")];
  const result = await fetch("http://127.0.0.1:" + port, { method: "POST", body: JSON.stringify(payload) });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), payload.map(c => ({ jsonrpc: "2.0", id: c.id, result: null })));
  const receipt = await fetch("http://127.0.0.1:" + port, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "eth_getBlockReceipts", params: ["0x62"] }) });
  assert.equal(receipt.status, 200);
  await receipt.text();
  assert.deepEqual(remote, [1, 3]);
  assert.deepEqual(local, [2]);
});
