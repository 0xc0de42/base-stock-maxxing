import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { toBeHex } from "ethers";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import { decodeClankerLaunch, openClankerIndex, type IndexResult } from "../../../backend/src/catalog/indexer/index.ts";
import { deployments, earliestDeploymentBlock } from "../../../backend/src/catalog/indexer/events.ts";
import { baseRpc } from "../../../backend/src/catalog/indexer/rpc.ts";
import { createClankerScanner } from "../../../backend/src/catalog/indexer/worker.ts";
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

test("Base receipt logs identify the emitter, token, and legacy LP positions without counting presale reservations", () => {
  assert.deepEqual(receipts.map(item => item.version), deployments.map(d => d.version));
  for (const fixture of receipts) {
    const decoded = decodeClankerLaunch(fixture.log);
    if (fixture.version === "v3 presale") {
      // This deployment delegates launches to v3. Its own ownership log is not a launch.
      assert.deepEqual(decoded, err({ code: "WRONG_TOPIC" }));
      continue;
    }
    const launch = success(decoded);
    assert.equal(launch.token, fixture.token);
    assert.equal(launch.version, fixture.version);
    assert.equal(launch.blockNumber, Number(fixture.log.blockNumber));
    assert.equal(launch.transactionHash, fixture.log.transactionHash);
    assert.equal(launch.factory.toLowerCase(), fixture.log.address.toLowerCase());
  }
  assert.deepEqual(token.positionId, some("1119330"));
  assert.deepEqual(success(decodeClankerLaunch(receipts[1].log)).positionId, some("1268295"));
  assert.deepEqual(success(decodeClankerLaunch(receipts[7].log)).symbol, none());
});

test("Clanker launch validation rejects altered, removed, mismatched and noncanonical events but keeps unreadable labels", () => {
  assert.deepEqual(decodeClankerLaunch({ ...log, address: toBeHex(2, 20) }), err({ code: "UNKNOWN_FACTORY" }));
  assert.deepEqual(decodeClankerLaunch({ ...log, topics: receipts[1].log.topics }), err({ code: "WRONG_TOPIC" }));
  for (const patch of [{ data: "0x12" }, { data: log.data + "00" }, { removed: true },
    { blockNumber: "0x1" }, { logIndex: "0x00" }, { topics: [...log.topics, hash(2)] }]) {
    assert.deepEqual(decodeClankerLaunch({ ...log, ...patch }), err({ code: "MALFORMED_EVENT" }));
  }
  const unreadable = success(decodeClankerLaunch({ ...log, data: log.data.replace("746f6b656e626f74", "ff6f6b656e626f74") }));
  assert.deepEqual(unreadable.name, none());
  assert.equal(unreadable.token, token.token);
});

test("SQLite preserves explicit gaps and retry counts across restart, commits atomically, and rejects replaced revisions", () => {
  const dir = mkdtempSync(join(tmpdir(), "clanker-index-"));
  try {
    const path = join(dir, "catalog.sqlite");
    const original = success(openClankerIndex(path, earliestDeploymentBlock));
    const n = token.blockNumber;
    success(original.observeHead(n));
    success(original.record([], { from: earliestDeploymentBlock, to: n - 2, hash: hash(1) }));
    success(original.failed({ from: n-1, to: n-1 }, { code: "RPC_FAILURE" }, 100));
    const checkpoint = { from: n, to: n, hash: token.blockHash };
    assert.deepEqual(original.record([token, { ...token, token: toBeHex(2,20) }], checkpoint), err({ code: "CONFLICTING_EVENT" }));
    assert.equal(success(original.reader.status()).total, 0);
    assert.deepEqual(success(original.reader.status()).newest, some(n-2));
    success(original.record([token, token], checkpoint));
    success(original.close());

    const index = success(openClankerIndex(path, earliestDeploymentBlock));
    const before = success(index.reader.status());
    assert.equal(before.total, 1);
    assert.equal(before.complete, false);
    assert.deepEqual(before.oldestGap, some({ from: n-1, to: n-1 }));
    assert.deepEqual(before.contiguousThrough, some(n-2));
    assert.deepEqual(before.newest, some(n));
    assert.deepEqual(before.lag, some(0));
    assert.deepEqual(before.coveredRanges, [{ start: earliestDeploymentBlock, end: n - 2 }, { start: n, end: n }]);
    assert.deepEqual(before.failures, [{ start: n - 1, end: n - 1, reason: "RPC_FAILURE", retryAt: 100 }]);
    assert.deepEqual(success(index.nextRange(1000,n,99)), none());
    assert.deepEqual(success(index.nextRange(1000,n,100)), before.oldestGap);
    success(index.record([], { from: n-1, to: n-1, hash: hash(2) }));
    const covered = success(index.reader.status());
    assert.equal(covered.complete, true);
    assert.equal(covered.failedRanges, 0);
    assert.equal(covered.retries, 1);
    success(index.rewind(n));
    assert.deepEqual(index.reader.lookup(before.revision,[token.token]), err({ code: "STALE_REVISION" }));
    assert.equal(success(index.reader.status()).total, 0);
    assert.deepEqual(success(index.reader.status()).oldestGap, some({from:n,to:n}));
    success(index.close());
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("a storage failure carries its cause, also when SQLite has already rolled the write back", () => {
  const dir = mkdtempSync(join(tmpdir(), "clanker-index-"));
  function cause(result: IndexResult<unknown>): string {
    assert(result.kind === "error" && result.error.code === "STORAGE" && result.error.cause instanceof Error);
    return result.error.cause.message;
  }
  try {
    const path = join(dir, "catalog.sqlite");
    const index = success(openClankerIndex(path, earliestDeploymentBlock));
    const passes = index.routePasses("deployment");
    success(index.record([token]));
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TRIGGER full BEFORE INSERT ON launches BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END");
      assert.equal(cause(index.record([{ ...token, logIndex: token.logIndex + 1 }])), "disk full");
      assert.equal(success(index.reader.status()).total, 1);
      db.exec("DROP TRIGGER full; UPDATE launches SET version='v9'; DROP TABLE routePasses");
    } finally { db.close(); }
    success(index.record([{ ...token, token: toBeHex(2, 20), logIndex: token.logIndex + 1 }]));
    assert.match(cause(index.reader.lookup(success(index.reader.status()).revision, [token.token])), /unknown factory: v9/);
    assert.match(cause(passes.all()), /no such table/);
    success(index.close());
    assert.match(cause(index.reader.status()), /finalized|not open/);
    writeFileSync(path, "not a database ".repeat(100));
    assert.equal(cause(openClankerIndex(path, earliestDeploymentBlock)), "file is not a database");
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("Indexed search handles literal substrings, aliases and revision-pinned navigation across 100,000 identities", () => {
  const index = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  try {
    for (let start=0; start<100_000; start+=1000) {
      const batch = Array.from({length:1000}, (_,offset) => {
        const n = start + offset + 1;
        return { ...token, token: toBeHex(n,20), logIndex:n, name: some(n===3 ? "Rose %_\"Red" : "Original"), symbol: some("SAME") };
      });
      success(index.record(batch));
    }
    const {reader} = index;
    const {revision,total} = success(reader.status());
    assert.equal(total,100_000);
    const filter = { revision, search: "" };
    const page = { ...filter, limit:50, offset:99_950 };
    const rows = success(reader.search(page));
    assert.equal(rows.length,50);
    assert.equal(rows[47].token,toBeHex(3,20));
    assert.equal(success(reader.count({...filter,search:"SaMe"})),100_000);
    for (const search of ["%_", "_\"R", "rose", toBeHex(3,20)]) {
      assert.deepEqual(success(reader.search({...page,search,offset:0})),[rows[47]]);
    }
    assert.deepEqual(success(reader.position(filter,rows[47].token)),some(99_997));
    assert.equal(success(reader.beforePosition(filter,rows[47])),99_997);
    assert.equal(success(reader.beforeName(filter,"Rose",rows[47].token)),99_999);
    assert.deepEqual(success(reader.position({ ...filter,exclude:[rows[47].token] },rows[47].token)),none());
    success(index.record([{ ...token,logIndex:100_001 }]));
    assert.deepEqual(success(reader.search(page)),rows);
    assert.deepEqual(success(reader.lookup(revision,[token.token])),[]);
    assert.equal(success(reader.status()).total,100_001);
  } finally { success(index.close()); }
});

test("Worker learns the Base RPC cap, keeps a gap during an outage, and rewinds a replaced canonical block", async () => {
  let time = 100, outage = false, replaced = false;
  const requests: number[] = [];
  const height = Number(log.blockNumber);
  const index = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  const rpc = baseRpc(settings, basePin, async (_input,init) => {
    const request = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0",id:request.id,result });
    if (request.method === "eth_chainId") return reply("0x7a69");
    if (request.method === "eth_getBlockByNumber") {
      const number = request.params[0] === "latest" ? log.blockNumber : request.params[0];
      return reply({ number, hash: replaced ? hash(99) : log.blockHash, transactions: [] });
    }
    assert.equal(request.method,"eth_getLogs");
    const {fromBlock,toBlock} = request.params[0];
    const count = Number(toBlock)-Number(fromBlock)+1;
    requests.push(count);
    if (count > 5) return Response.json({ jsonrpc:"2.0", id:request.id,
      error: { code:-32615, message:"eth_getLogs is limited to a 5 range" } }, {status:413});
    if (outage) return new Response(null,{status:503});
    if (replaced) return reply([]);
    return reply([log]);
  });
  const scan = createClankerScanner(index,rpc,() => time);
  assert.deepEqual(await scan(),ok({width:5,advanced:true}));
  assert.deepEqual(requests,[1000,5]);
  const initial = success(index.reader.status());
  assert.equal(initial.total,1);
  assert.equal(initial.complete,false);
  assert.deepEqual(initial.newest,some(height));
  outage = true;
  assert.deepEqual(await scan(),err({code:"RPC_FAILURE"}));
  assert.equal(success(index.reader.status()).failedRanges,1);
  assert.deepEqual(success(index.reader.lookup(initial.revision,[token.token])),[token]);
  replaced = true;
  outage = false;
  time += 31_000;
  assert.deepEqual(await scan(),ok({width:5,advanced:true}));
  assert.equal(success(index.reader.status()).total,0);
  assert.deepEqual(index.reader.lookup(initial.revision,[token.token]),err({code:"STALE_REVISION"}));
  success(index.close());
});

test("Base RPC rejects noncanonical receipts, wrong chains, and inconclusive block reconciliation", async () => {
  const rpc = baseRpc(settings,basePin,async (_input,init) => {
    const request = JSON.parse(String(init?.body));
    const result = request.method === "eth_chainId" ? "0x2105" :
      request.method === "eth_getBlockReceipts" ? [] :
      request.method === "eth_getTransactionReceipt" ? { ...log, logs:[log], status:"0x1" } :
      { number:log.blockNumber,hash:hash(7),transactions:[log.transactionHash] };
    return Response.json({ jsonrpc:"2.0",id:request.id,result });
  });
  assert.deepEqual(await rpc.checkChain(),err({code:"WRONG_CHAIN"}));
  assert.deepEqual(await rpc.receiptBatch([log.transactionHash],() => true),err({code:"REORG"}));
  const block = success(await rpc.readBlock(token.blockNumber));
  assert.deepEqual(await rpc.reconcile(block),err({code:"INCOMPLETE_RECEIPTS"}));
});

test("discovery prioritizes the fork's launches and preserves anchors and explicit newest ordering", () => {
  const index = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  try {
    const launches = [0, 1, 2, 3].map(i => ({ ...token, blockNumber: token.blockNumber + i,
      blockHash: hash(i + 1), token: toBeHex(i + 1, 20) }));
    success(index.record(launches));
    const base = { revision: success(index.reader.status()).revision, search: "", limit: 4, offset: 0 };
    const filter = { ...base, preferThroughBlock: token.blockNumber + 1 };
    const order = success(index.reader.search(filter));
    assert.deepEqual(order, [launches[1], launches[0], launches[3], launches[2]]);
    order.forEach((launch, rank) => assert.deepEqual(success(index.reader.position(filter, launch.token)), some(rank)));
    assert.deepEqual(success(index.reader.search(base)), [...launches].reverse());
  } finally { success(index.close()); }
});

test("exact discovery shares in-flight hints, ignores unrelated records, respects throttling and serves saved evidence", async () => {
  const { priorityLaunches } = await import("../../../backend/src/catalog/priorityLaunches.ts");
  const index = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  let calls = 0;
  const hints = priorityLaunches(index, baseRpc(settings, basePin), async url => {
    calls++;
    assert.equal(new URL(String(url)).searchParams.get("q"), token.token.toLowerCase());
    if (calls === 1) return Response.json({ data: [{ chain_id: 8453, contract_address: toBeHex(7,20),
      type: deployments[0].type, factory_address: token.factory, tx_hash: token.transactionHash }] });
    return new Response(null, { status: 429, headers: { "retry-after": "60" } });
  });
  try {
    const lookups = await Promise.all([hints.exact(token.token), hints.exact(token.token)]);
    assert.equal(calls, 1);
    assert.deepEqual(lookups, [err({ code: "INDEXING" }), err({ code: "INDEXING" })]);
    assert.deepEqual(await hints.exact(token.token), err({ code: "THROTTLED" }));
    assert.deepEqual(await hints.exact(token.token), err({ code: "THROTTLED" }));
    success(index.record([token]));
    assert.deepEqual(await hints.exact(token.token), ok(some(token)));
    assert.equal(calls, 2);
  } finally { await hints.drain(); success(index.close()); }
});

test("a provider page keeps what its request threw, and an error status has no cause", async () => {
  const { priorityLaunches } = await import("../../../backend/src/catalog/priorityLaunches.ts");
  const index = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  const cause = new TypeError("fetch failed");
  let offline = true;
  const hints = priorityLaunches(index, baseRpc(settings, basePin), async () => {
    if (offline) throw cause;
    return new Response(null, { status: 500 });
  });
  try {
    const failed = await hints.ingest({ kind: "recent", cursor: none() });
    assert.deepEqual(failed, err({ code: "RPC_FAILURE", cause }));
    offline = false;
    assert.deepEqual(await hints.ingest({ kind: "recent", cursor: none() }), err({ code: "RPC_FAILURE" }));
  } finally { success(index.close()); }
});
