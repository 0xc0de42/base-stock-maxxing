import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { toBeHex } from "ethers";
import { z } from "zod";
import { err, none, ok } from "@fusion/catalog-contracts";
import { decodeClankerLaunch, openClankerIndex, type ClankerIndex, type ClankerLaunch, type IndexResult } from "../../../backend/src/catalog/indexer/index.ts";
import { deployments } from "../../../backend/src/catalog/indexer/events.ts";
import { priorityLaunches } from "../../../backend/src/catalog/priorityLaunches.ts";
import { baseRpc } from "../../../backend/src/catalog/indexer/rpc.ts";
import { indexedFork } from "../../../backend/src/assets/indexedFork.ts";
import { backendSettings } from "../../helpers/backend-settings.mts";
import receipts from "./fixtures/clanker-logs.json" with { type: "json" };

const settings = backendSettings({ RPC_URL: "http://127.0.0.1:1" });

function success<T>(result: IndexResult<T>): T {
  assert.equal(result.kind, "ok", JSON.stringify(result));
  return result.value;
}
const hash = (n: number) => toBeHex(n, 32);
const hex = (n: number) => "0x" + n.toString(16);
const pin = indexedFork.number;
const [first, second] = receipts;
const below = success(decodeClankerLaunch(first.log));
const inScope = success(decodeClankerLaunch(second.log));
const bound = inScope.blockNumber;
const noLaunch = { token: toBeHex(9, 20), version: first.version, hash: hash(77) };

type Reply = { result: unknown } | { error: { code: number; message: string } };
const request = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()) });
const receiptOf = (log: typeof first.log): Reply => ({ result: { ...log, logs: [log], status: "0x1" } });
const ordinary = (txHash: unknown): Reply =>
  txHash === below.transactionHash ? receiptOf(first.log)
  : txHash === inScope.transactionHash ? receiptOf(second.log)
  : { result: { transactionHash: noLaunch.hash, transactionIndex: "0x0", blockHash: hash(5),
    blockNumber: hex(bound), status: "0x1", logs: [] } };

/** The canonical header of a fixture launch's block. */
function header(number: unknown) {
  const launch = [below, inScope].find(l => hex(l.blockNumber) === number);
  assert.ok(launch);
  const transactions = Array.from({ length: launch.transactionIndex + 1 }, (_, i) =>
    i === launch.transactionIndex ? launch.transactionHash : hash(1000 + i));
  return { number, hash: launch.blockHash, transactions };
}
/** A fork RPC fake serving canonical fixture headers; receipts come from `receipt`. */
function forkRpc(reads: string[], receipt: (txHash: unknown) => Reply = ordinary): typeof fetch {
  return async (_input, init) => {
    const body: unknown = JSON.parse(String(init?.body));
    const replies = z.array(request).parse(Array.isArray(body) ? body : [body]).map(({ id, method, params }) => {
      if (method === "eth_getTransactionReceipt") reads.push(String(params[0]));
      const reply: Reply = method === "eth_chainId" ? { result: "0x7a69" }
        : method === "eth_getTransactionReceipt" ? receipt(params[0])
        : method === "eth_getBlockByNumber" ? { result: header(params[0]) }
        : { result: "0x" };
      return { jsonrpc: "2.0", id, ...reply };
    });
    return Response.json(Array.isArray(body) ? replies : replies[0]);
  };
}
type Hint = { token: string; version: string; hash: string };
const hintOf = (launch: ClankerLaunch): Hint => ({ token: launch.token, version: launch.version, hash: launch.transactionHash });
/** clanker.world pages carry only the token identity and its transaction hash. */
function provider(hints: readonly Hint[]): typeof fetch {
  return async () => Response.json({ data: hints.map(({ token, version, hash }) => {
    const deployment = deployments.find(d => d.version === version);
    assert.ok(deployment);
    return { chain_id: 8453, contract_address: token, type: deployment.type, factory_address: deployment.factory, tx_hash: hash };
  }) });
}
function complete(index: ClankerIndex) {
  success(index.record([], { from: index.fromBlock, to: pin, hash: hash(pin) }));
  success(index.observeHead(pin));
}
async function trending(index: ClankerIndex, hints: readonly Hint[]) {
  const priority = priorityLaunches(index, baseRpc(settings), provider(hints));
  try { return await priority.ingest({ kind: "trending", cursor: none() }); }
  finally { await priority.drain(); }
}

test("a hinted receipt below the start block is read once across cycles and reopening the catalog", async (t: TestContext) => {
  const reads: string[] = [];
  const rpc = t.mock.method(globalThis, "fetch", forkRpc(reads));
  const dir = mkdtempSync(join(tmpdir(), "clanker-exclusions-"));
  const path = join(dir, "catalog.sqlite");
  try {
    const index = success(openClankerIndex(path, bound));
    complete(index);
    for (let cycle = 0; cycle < 3; cycle++) success(await trending(index, [hintOf(below)]));
    assert.deepEqual(reads, [below.transactionHash]);
    assert.equal(success(index.reader.status()).total, 0);
    success(index.close());

    const reopened = success(openClankerIndex(path, bound));
    try {
      const calls = rpc.mock.callCount();
      success(await trending(reopened, [hintOf(below)]));
      const priority = priorityLaunches(reopened, baseRpc(settings), provider([hintOf(below)]));
      assert.deepEqual(await priority.exact(below.token), ok(none()));
      await priority.drain();
      // Neither the chain check nor the receipt is requested again.
      assert.equal(rpc.mock.callCount(), calls);
      assert.deepEqual(reads, [below.transactionHash]);
    } finally { success(reopened.close()); }

    // A lowered start block brings the launch back into scope for the same pin.
    const lowered = success(openClankerIndex(path, below.blockNumber));
    try {
      success(await trending(lowered, [hintOf(below)]));
      assert.deepEqual(reads, [below.transactionHash, below.transactionHash]);
      assert.equal(success(lowered.reader.status()).total, 1);
    } finally { success(lowered.close()); }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("in-scope launches still index beside a receipt without a launch, which is read once", async (t: TestContext) => {
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", forkRpc(reads));
  const index = success(openClankerIndex(":memory:", bound));
  try {
    complete(index);
    const hints = [hintOf(inScope), noLaunch];
    success(await trending(index, hints));
    success(await trending(index, hints));
    assert.deepEqual(reads, [inScope.transactionHash, noLaunch.hash]);
    const status = success(index.reader.status());
    assert.equal(status.total, 1);
    assert.deepEqual(success(index.reader.lookup(status.revision, [inScope.token])).map(l => l.transactionHash), [inScope.transactionHash]);
    const priority = priorityLaunches(index, baseRpc(settings), provider([noLaunch]));
    assert.deepEqual(await priority.exact(noLaunch.token), ok(none()));
    await priority.drain();
    assert.equal(reads.length, 2);
  } finally { success(index.close()); }
});

test("transient receipt failures and receipts missing from the fork are retried on every hint", async (t: TestContext) => {
  const failures: [Reply, string][] = [
    [{ error: { code: 429, message: "Too Many Requests" } }, "THROTTLED"],
    [{ error: { code: -32000, message: "request timed out" } }, "TIMEOUT"],
    [{ error: { code: -32603, message: "upstream failure" } }, "RPC_FAILURE"],
    // Not on the fork (after the pin): Anvil returns no receipt. This fails the batch as before.
    [{ result: null }, "INVALID_RESPONSE"],
  ];
  for (const [reply, code] of failures) {
    const reads: string[] = [];
    let failing = true;
    const answer = (txHash: unknown) => failing ? reply : ordinary(txHash);
    t.mock.method(globalThis, "fetch", forkRpc(reads, answer));
    const index = success(openClankerIndex(":memory:", bound));
    try {
      complete(index);
      for (let cycle = 0; cycle < 2; cycle++)
        assert.deepEqual(await trending(index, [hintOf(below)]), err({ code }));
      failing = false;
      success(await trending(index, [hintOf(below)]));
      success(await trending(index, [hintOf(below)]));
      assert.deepEqual(reads, Array(3).fill(below.transactionHash), code);
    } finally { success(index.close()); }
    t.mock.restoreAll();
  }
});
