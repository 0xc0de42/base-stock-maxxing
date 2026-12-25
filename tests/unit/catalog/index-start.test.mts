import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { toBeHex } from "ethers";
import { z } from "zod";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import { decodeClankerLaunch, openClankerIndex, type ClankerIndex, type IndexResult } from "../../../backend/src/catalog/indexer/index.ts";
import { deployments, earliestDeploymentBlock } from "../../../backend/src/catalog/indexer/events.ts";
import { baseRpc } from "../../../backend/src/catalog/indexer/rpc.ts";
import { indexStartBlock } from "../../../backend/src/catalog/indexer/startBlock.ts";
import { createClankerScanner } from "../../../backend/src/catalog/indexer/worker.ts";
import { priorityLaunches, providerPageRotation } from "../../../backend/src/catalog/priorityLaunches.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import receipts from "./fixtures/clanker-logs.json" with { type: "json" };

const settings = backendSettings({ RPC_URL: "http://127.0.0.1:1" });

function success<T>(result: IndexResult<T>): T {
  assert.equal(result.kind, "ok", JSON.stringify(result));
  return result.value;
}
const log = receipts[0].log;
const token = success(decodeClankerLaunch(log));
const hash = (n: number) => toBeHex(n, 32);
const hex = (n: number) => "0x" + n.toString(16);
// Staging's catalog covers this block through its pin; the repository pin lies above it.
const stagingStart = 66_837_943;
const pin = basePin.blockNumber;

type Call = { method: string; params: unknown[] };
const request = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()) });
/** A JSON-RPC fake that records every request and serves the pin as the head. */
function recordingRpc(calls: Call[], receipt?: unknown): typeof fetch {
  return async (_input, init) => {
    const body: unknown = JSON.parse(String(init?.body));
    const requests = z.array(request).parse(Array.isArray(body) ? body : [body]);
    const replies = requests.map(({ id, method, params }) => {
      calls.push({ method, params });
      const result = method === "eth_chainId" ? "0x7a69"
        : method === "eth_getBlockByNumber" ? { number: params[0] === "latest" ? hex(pin) : params[0], hash: hash(pin), transactions: [] }
        : method === "eth_getTransactionReceipt" ? receipt
        : [];
      return { jsonrpc: "2.0", id, result };
    });
    return Response.json(Array.isArray(body) ? replies : replies[0]);
  };
}
function coveredFrom(index: ClankerIndex, from: number) {
  success(index.record([], { from, to: pin, hash: hash(pin) }));
  success(index.observeHead(pin));
}

test("the index start block defaults to the earliest deployment and accepts only blocks from there through the pin", () => {
  assert.equal(earliestDeploymentBlock, Math.min(...deployments.map(d => d.firstBlock)));
  assert.deepEqual(indexStartBlock(none(), pin), ok(earliestDeploymentBlock));
  assert.deepEqual(indexStartBlock(some(stagingStart), pin), ok(stagingStart));
  assert.deepEqual(indexStartBlock(some(earliestDeploymentBlock), pin), ok(earliestDeploymentBlock));
  assert.deepEqual(indexStartBlock(some(pin), pin), ok(pin));
  assert.deepEqual(indexStartBlock(some(earliestDeploymentBlock - 1), pin), err({ code: "INDEX_START_BELOW_DEPLOYMENTS" }));
  assert.deepEqual(indexStartBlock(some(0), pin), err({ code: "INDEX_START_BELOW_DEPLOYMENTS" }));
  assert.deepEqual(indexStartBlock(some(pin + 1), pin), err({ code: "INDEX_START_ABOVE_PIN" }));
  for (const invalid of [earliestDeploymentBlock - 1, 1.5, Number.NaN])
    assert.deepEqual(openClankerIndex(":memory:", invalid), err({ code: "INVALID_QUERY" }));
});

test("the launch index scans through the pin it is given and refuses logs after it", async () => {
  const calls: Call[] = [];
  const lower = pin - 5000;
  const rpc = baseRpc(settings, { ...basePin, blockNumber: lower }, recordingRpc(calls));
  assert.equal((await rpc.logs({ from: lower, to: lower + 1 })).kind, "error");
  assert.equal(calls.length, 0);
  const index = success(openClankerIndex(":memory:", stagingStart));
  try {
    assert.deepEqual(await createClankerScanner(index, rpc, () => 100)(), ok({ width: 1000, advanced: true }));
    // The node's head is the repository pin, which is later than the pin of this client.
    const logs = calls.find(call => call.method === "eth_getLogs");
    assert.ok(logs);
    assert.equal(z.array(z.looseObject({ toBlock: z.string() })).parse(logs.params)[0].toBlock, hex(lower));
  } finally { success(index.close()); }
});

test("coverage from the start block through the pin is complete and the worker requests no history", async () => {
  const calls: Call[] = [];
  const index = success(openClankerIndex(":memory:", stagingStart));
  try {
    coveredFrom(index, stagingStart);
    const status = success(index.reader.status());
    assert.equal(status.complete, true);
    assert.deepEqual(status.contiguousThrough, some(pin));
    assert.deepEqual(status.oldestGap, none());
    assert.deepEqual(status.coveredRanges, [{ start: stagingStart, end: pin }]);
    const scan = createClankerScanner(index, baseRpc(settings, basePin, recordingRpc(calls)), () => 100);
    for (const priority of [Number.MAX_SAFE_INTEGER, pin, "historical"] as const)
      assert.deepEqual(await scan(priority), ok({ width: 1000, advanced: false }));
    // Only the head refresh: no logs, block receipts or block reads below the pin.
    assert.deepEqual(calls, [{ method: "eth_chainId", params: [] }, { method: "eth_getBlockByNumber", params: ["latest", false] }]);
  } finally { success(index.close()); }
});

test("the same coverage under the default start block still backfills the earlier history", async () => {
  const calls: Call[] = [];
  const index = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  try {
    coveredFrom(index, stagingStart);
    const status = success(index.reader.status());
    assert.equal(status.complete, false);
    assert.deepEqual(status.oldestGap, some({ from: earliestDeploymentBlock, to: stagingStart - 1 }));
    const scan = createClankerScanner(index, baseRpc(settings, basePin, recordingRpc(calls)), () => 100);
    assert.deepEqual(await scan("historical"), ok({ width: 1000, advanced: true }));
    const logs = calls.find(call => call.method === "eth_getLogs");
    assert.ok(logs);
    assert.deepEqual(logs.params, [{ fromBlock: hex(stagingStart - 1000), toBlock: hex(stagingStart - 1),
      address: deployments.map(d => d.factory), topics: [[...new Set(deployments.map(d => d.tokenCreatedTopic))]] }]);
  } finally { success(index.close()); }
});

test("a start block above existing coverage ignores the coverage, failures and launches below it", () => {
  const dir = mkdtempSync(join(tmpdir(), "clanker-start-"));
  try {
    const n = token.blockNumber, from = n + 10, head = n + 100;
    const below = token;
    const above = { ...token, token: toBeHex(2, 20), blockNumber: n + 20, blockHash: hash(20), logIndex: 1 };
    const path = join(dir, "catalog.sqlite"), sparse = join(dir, "sparse.sqlite");
    const earlier = success(openClankerIndex(path, earliestDeploymentBlock));
    success(earlier.record([below, above]));
    success(earlier.record([], { from: n - 10, to: n + 15, hash: hash(1) }));
    success(earlier.record([], { from: n + 40, to: n + 50, hash: hash(2) }));
    success(earlier.failed({ from: n - 20, to: n - 11 }, { code: "RPC_FAILURE" }, 100));
    success(earlier.observeHead(head));
    assert.equal(success(earlier.reader.status()).total, 2);
    success(earlier.close());

    const index = success(openClankerIndex(path, from));
    try {
      const status = success(index.reader.status());
      assert.equal(status.total, 1);
      assert.equal(status.complete, false);
      assert.deepEqual(status.coveredRanges, [{ start: from, end: n + 15 }, { start: n + 40, end: n + 50 }]);
      assert.deepEqual(status.contiguousThrough, some(n + 15));
      assert.deepEqual(status.oldestGap, some({ from: n + 16, to: n + 39 }));
      assert.equal(status.failedRanges, 0);
      assert.deepEqual(status.failures, []);
      const filter = { revision: status.revision, search: "" };
      assert.deepEqual(success(index.reader.search({ ...filter, limit: 10, offset: 0 })), [above]);
      assert.equal(success(index.reader.count(filter)), 1);
      assert.deepEqual(success(index.reader.lookup(status.revision, [below.token])), []);
      assert.deepEqual(success(index.reader.position(filter, below.token)), none());
      assert.deepEqual(success(index.nextRange(1000, n + 39, 0)), some({ from: n + 16, to: n + 39 }));
      assert.deepEqual(success(index.nextRange(5, n + 12, 0)), none());
      assert.deepEqual(index.record([below]), err({ code: "INVALID_QUERY" }));
      assert.deepEqual(index.record([], { from: from - 1, to: from, hash: hash(3) }), err({ code: "INVALID_QUERY" }));
    } finally { success(index.close()); }

    const old = success(openClankerIndex(sparse, earliestDeploymentBlock));
    success(old.record([], { from: n - 10, to: n + 5, hash: hash(1) }));
    success(old.observeHead(head));
    success(old.close());
    const raised = success(openClankerIndex(sparse, from));
    try {
      assert.deepEqual(success(raised.reader.status()).coveredRanges, []);
      assert.deepEqual(success(raised.reader.status()).oldestGap, some({ from, to: head }));
      assert.deepEqual(success(raised.nextRange(1000, "historical", 0)), some({ from, to: head }));
    } finally { success(raised.close()); }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("receipts below the start block are dropped before their block headers are read", async () => {
  const receipt = { ...log, logs: [log], status: "0x1" };
  const calls: Call[] = [];
  const rpc = baseRpc(settings, basePin, recordingRpc(calls, receipt));
  const from = (start: number) => (launch: { blockNumber: number }) => launch.blockNumber >= start;
  assert.deepEqual(await rpc.receiptBatch([token.transactionHash], from(token.blockNumber + 1)), ok({ launches: [],
    excluded: [{ transactionHash: token.transactionHash, blockNumber: token.blockNumber, reason: "BELOW_START" }] }));
  assert.deepEqual(calls.map(call => call.method), ["eth_getTransactionReceipt"]);
  calls.length = 0;
  // At or above the bound the batch reads the header and checks the launch against it.
  assert.deepEqual(await rpc.receiptBatch([token.transactionHash], from(token.blockNumber)), err({ code: "REORG" }));
  assert.deepEqual(calls.map(call => call.method), ["eth_getTransactionReceipt", "eth_getBlockByNumber"]);
});

test("provider hints for a launch below the start block are neither listed nor reported as indexing", async (t: TestContext) => {
  const calls: Call[] = [];
  t.mock.method(globalThis, "fetch", recordingRpc(calls, { ...log, logs: [log], status: "0x1" }));
  const index = success(openClankerIndex(":memory:", token.blockNumber + 1));
  coveredFrom(index, token.blockNumber + 1);
  const hints = priorityLaunches(index, baseRpc(settings, basePin), async () => Response.json({ data: [{ chain_id: 8453,
    contract_address: token.token, type: deployments[0].type, factory_address: token.factory, tx_hash: token.transactionHash }] }));
  try {
    assert.deepEqual(await hints.exact(token.token), ok(none()));
    assert.deepEqual(calls.map(call => call.method), ["eth_chainId", "eth_getTransactionReceipt"]);
    assert.equal(success(index.reader.status()).total, 0);
  } finally { await hints.drain(); success(index.close()); }
  assert.ok(providerPageRotation(earliestDeploymentBlock).includes("oldest"));
  assert.ok(!providerPageRotation(stagingStart).includes("oldest"));
});
