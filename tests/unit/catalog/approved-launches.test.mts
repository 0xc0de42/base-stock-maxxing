import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { toBeHex } from "ethers";
import { z } from "zod";
import { err, none } from "@fusion/catalog-contracts";
import { decodeClankerLaunch, openClankerIndex, type ApprovedLaunch, type ClankerIndex, type IndexError, type IndexResult } from "../../../backend/src/catalog/indexer/index.ts";
import { earliestDeploymentBlock } from "../../../backend/src/catalog/indexer/events.ts";
import { baseRpc } from "../../../backend/src/catalog/indexer/rpc.ts";
import { ingestClankerReceipts } from "../../../backend/src/catalog/indexer/worker.ts";
import { approvedLaunches, startApprovedIngestion } from "../../../backend/src/catalog/approvedLaunches.ts";
import { indexedFork } from "../../../backend/src/assets/indexedFork.ts";
import { clanker } from "../../../scripts/demo/curated/recipes.ts";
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
const start = 66_837_943;
const logs = receipts.map(entry => entry.log);
const launches = logs.map(decodeClankerLaunch).flatMap(result => result.kind === "ok" ? [result.value] : [])
  .filter(launch => launch.blockNumber < start && launch.version !== "v5");
const [first, second, third] = launches;
const approve = (launch: typeof first): ApprovedLaunch =>
  ({ token: launch.token, transactionHash: launch.transactionHash, blockNumber: launch.blockNumber });

const request = z.object({ id: z.number(), method: z.string(), params: z.array(z.unknown()) });
/** Serves the fixture receipts with canonical headers. `failing` receipts answer with an RPC error. */
function forkRpc(reads: string[], failing: Set<string> = new Set()): typeof fetch {
  return async (_input, init) => {
    const body: unknown = JSON.parse(String(init?.body));
    const replies = z.array(request).parse(Array.isArray(body) ? body : [body]).map(({ id, method, params }) => {
      const reply = { jsonrpc: "2.0", id };
      if (method === "eth_chainId") return { ...reply, result: "0x7a69" };
      if (method === "eth_getTransactionReceipt") {
        const wanted = String(params[0]);
        reads.push(wanted);
        if (failing.has(wanted)) return { ...reply, error: { code: -32603, message: "upstream failure" } };
        const log = logs.find(entry => entry.transactionHash.toLowerCase() === wanted);
        return { ...reply, result: { ...log, logs: [log], status: "0x1" } };
      }
      const launch = launches.find(entry => hex(entry.blockNumber) === params[0]);
      if (method !== "eth_getBlockByNumber" || !launch) return { ...reply, result: "0x" };
      return { ...reply, result: { number: params[0], hash: launch.blockHash, transactions: Array.from(
        { length: launch.transactionIndex + 1 }, (_, i) => i === launch.transactionIndex ? launch.transactionHash : hash(1000 + i)) } };
    });
    return Response.json(Array.isArray(body) ? replies : replies[0]);
  };
}
function cover(index: ClankerIndex) {
  success(index.record([], { from: index.fromBlock, to: pin, hash: hash(pin) }));
  success(index.observeHead(pin));
}
function listed(index: ClankerIndex): string[] {
  const { revision } = success(index.reader.status());
  return success(index.reader.search({ revision, search: "", offset: 0, limit: 100 })).map(launch => launch.token);
}

test("the approved list is valid, fits the pin and holds every Clanker token the demo portfolios need", () => {
  const all = approvedLaunches(Number.MAX_SAFE_INTEGER);
  assert.equal(all.length, 56);
  assert.ok(all.every(entry => entry.blockNumber >= earliestDeploymentBlock));
  assert.deepEqual(approvedLaunches(all[0].blockNumber).filter(entry => entry.blockNumber > all[0].blockNumber), []);
  const approved = new Set(all.map(entry => entry.token));
  const needed = Object.values(clanker).map(address => address.toLowerCase());
  assert.ok(needed.length > 0);
  assert.deepEqual(needed.filter(token => !approved.has(token)), []);
});

test("the index lists an approved launch below its start block and still rejects every other one there", async (t: TestContext) => {
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", forkRpc(reads));
  const dir = mkdtempSync(join(tmpdir(), "clanker-approved-"));
  const path = join(dir, "catalog.sqlite");
  try {
    // Before the approval both receipts are remembered as below the start block.
    const before = success(openClankerIndex(path, start));
    cover(before);
    assert.deepEqual(success(await ingestClankerReceipts(before, baseRpc(settings), [first.transactionHash, second.transactionHash])), []);
    assert.deepEqual(listed(before), []);
    success(before.close());

    const index = success(openClankerIndex(path, start, [approve(first)]));
    const hashes = [first.transactionHash, second.transactionHash];
    assert.deepEqual(success(await ingestClankerReceipts(index, baseRpc(settings), hashes)).map(launch => launch.token), [first.token]);
    assert.deepEqual(reads, [...hashes, first.transactionHash]);
    assert.deepEqual(index.record([second]), err({ code: "INVALID_QUERY" }));
    // The right token from another transaction is not the approved launch.
    assert.deepEqual(index.record([{ ...first, transactionHash: hash(9) }]), err({ code: "INVALID_QUERY" }));
    const status = success(index.reader.status());
    assert.equal(status.total, 1);
    assert.equal(status.complete, true);
    assert.deepEqual(status.coveredRanges, [{ start, end: pin }]);
    assert.deepEqual(listed(index), [first.token]);
    assert.equal(success(index.reader.count({ revision: status.revision, search: "" })), 1);
    assert.deepEqual(success(index.nextRange(1000, "historical", 0)), none());
    success(index.close());

    // Withdrawing the approval hides the row again.
    const withdrawn = success(openClankerIndex(path, start));
    assert.deepEqual(listed(withdrawn), []);
    assert.equal(success(withdrawn.reader.status()).total, 0);
    success(withdrawn.close());
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("ingestion records approved launches once, retries failures last and reports a receipt without the launch", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads: string[] = [], errors: IndexError[] = [];
  const failing = new Set([first.transactionHash]);
  t.mock.method(globalThis, "fetch", forkRpc(reads, failing));
  const wrong: ApprovedLaunch = { ...approve(third), token: toBeHex(7, 20) };
  const approved = [approve(first), wrong, approve(second)];
  const index = success(openClankerIndex(":memory:", start, approved));
  async function run(steps: number) {
    const worker = startApprovedIngestion(index, baseRpc(settings), approved, error => errors.push(error));
    for (let i = 0; i < steps; i++) {
      t.mock.timers.tick(5_000);
      for (let turn = 0; turn < 50; turn++) await setImmediate();
    }
    await worker.stop();
  }
  try {
    cover(index);
    await run(3);
    assert.deepEqual(reads, [first.transactionHash, third.transactionHash, second.transactionHash]);
    assert.deepEqual(errors, [{ code: "RPC_FAILURE" }, { code: "NO_LAUNCH" }]);
    assert.deepEqual(listed(index), [second.token]);
    failing.clear();
    reads.length = 0;
    await run(6);
    assert.deepEqual(reads, [first.transactionHash, third.transactionHash]);
    assert.deepEqual(new Set(listed(index)), new Set([first.token, second.token]));
    assert.deepEqual(success(index.excluded([first.transactionHash])), new Set());
  } finally { success(index.close()); }
});
