import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { numberToHex } from "viem";
import { z } from "zod";
import { verifyCreation } from "../src/bindings.js";
import { bindingClient } from "../src/deployment.js";
import { localSources } from "../src/sources.js";
import { blockReceipts } from "../src/receipts.js";

const word = (i: number) => numberToHex(i, { size: 32 });
const address = (i: number) => numberToHex(i, { size: 20 });
const block = { number: 15n, hash: word(15), gasUsed: 42_000n };
const header = { number: "0xf", hash: block.hash, gasUsed: "0xa410", transactions: [word(1), word(2)] };
const first = {
  blockHash: block.hash,
  blockNumber: "0xf",
  transactionHash: word(1),
  transactionIndex: "0x0",
  status: "0x1",
  from: address(1),
  to: address(2),
  logs: [],
  cumulativeGasUsed: "0x5208",
};
const second = { ...first, transactionHash: word(2), transactionIndex: "0x1", cumulativeGasUsed: "0xa410" };

const query = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()) });
type Reply = { result: unknown } | { error: { code: number; message: string } } | "unavailable";
const failed: Reply = { error: { code: -32603, message: "upstream timed out" } };
const unavailable = { kind: "error", error: { code: "RECEIPT_UNAVAILABLE" } };
const invalid = { kind: "error", error: { code: "INVALID_RECEIPT" } };

// Serve the replies in order and record every request, using the real client.
async function fork(t: TestContext, replies: Reply[]) {
  const requests: unknown[][] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const { id, method, params } = query.parse(JSON.parse(body));
      requests.push([method, ...params]);
      const reply = replies.shift() ?? "unavailable";
      response.writeHead(reply === "unavailable" ? 503 : 200, { "Content-Type": "application/json" });
      response.end(reply === "unavailable" ? "{}" : JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const bound = server.address();
  assert.ok(bound && typeof bound !== "string");
  return { client: bindingClient("http://127.0.0.1:" + bound.port), requests };
}

const headerRead = ["eth_getBlockByNumber", "0xf", false];
const receiptRead = (i: number) => ["eth_getTransactionReceipt", word(i)];

await test("block evidence recovers from transient failures by repeating only the failed read", async (t) => {
  const { client, requests } = await fork(t, [
    "unavailable",
    { result: header },
    { result: first },
    failed,
    { result: null },
    { result: second },
  ]);
  const result = await blockReceipts(client, block);
  assert.equal(result.kind, "ok");
  assert.deepEqual(
    result.value.map((receipt) => receipt.transactionHash),
    [word(1), word(2)],
  );
  assert.deepEqual(requests, [headerRead, headerRead, receiptRead(1), receiptRead(2), receiptRead(2), receiptRead(2)]);
});

await test("block evidence stays unavailable after two retries", async (t) => {
  const { client, requests } = await fork(t, [{ result: header }, failed, failed, failed, { result: first }]);
  assert.deepEqual(await blockReceipts(client, block), unavailable);
  assert.deepEqual(requests, [headerRead, receiptRead(1), receiptRead(1), receiptRead(1)]);
});

await test("invalid block evidence fails without another read", async (t) => {
  for (const [replies, expected] of [
    [[{ result: { ...header, hash: word(16) } }], invalid],
    [[{ result: { ...header, gasUsed: "0x1" } }], invalid],
    [[{ result: header }, { result: { ...first, blockHash: word(16) } }], invalid],
    [[{ result: header }, { result: { ...first, transactionHash: word(2) } }], invalid],
    [[{ result: header }, { result: first }, { result: { ...second, cumulativeGasUsed: "0xa411" } }], invalid],
    // Viem cannot decode this quantity and throws a plain SyntaxError.
    [[{ result: header }, { result: { ...first, blockNumber: "0xzz" } }], unavailable],
  ] satisfies [Reply[], unknown][]) {
    const count = replies.length;
    const { client, requests } = await fork(t, [...replies, { result: first }]);
    assert.deepEqual(await blockReceipts(client, block), expected);
    assert.equal(requests.length, count);
  }
});

await test("the creation proof retries its receipt, then rejects invalid evidence once", async (t) => {
  const [source] = localSources.parse([
    {
      chainId: 31337,
      settlementToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      contracts: { factory: address(2), implementation: address(3), executor: address(4) },
      deploymentBlock: 10,
      anchorHash: word(10),
      codeHashes: { factory: word(1), implementation: word(2), executor: word(3) },
      issuanceModel: "clanker-vault",
      executionVersion: 5,
      routePolicyVersion: 1,
      executorDeployment: { deploymentBlock: 9, anchorHash: word(9), verifier: address(7) },
    },
  ]);
  // The proof reads only these fields before it accepts the receipt.
  const event = {
    block: { ...block, timestamp: 100n },
    transaction: { hash: word(1), transactionIndex: 0, from: address(1), to: address(2) },
    log: { address: address(2), logIndex: 0, removed: false, data: "0x", topics: [] },
  } as unknown as Parameters<typeof verifyCreation>[2];

  // This receipt has no creation logs, so validation must reject it.
  const recovered = await fork(t, [failed, "unavailable", { result: first }, { result: first }]);
  assert.deepEqual(await verifyCreation(recovered.client, address(2), event, source), invalid);
  assert.deepEqual(recovered.requests, [receiptRead(1), receiptRead(1), receiptRead(1)]);

  const down = await fork(t, []);
  assert.deepEqual(await verifyCreation(down.client, address(2), event, source), unavailable);
  assert.deepEqual(down.requests, [receiptRead(1), receiptRead(1), receiptRead(1)]);
});
