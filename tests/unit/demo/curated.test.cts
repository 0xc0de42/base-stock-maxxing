import { reviewRead } from "../../../scripts/demo/curated/read";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ZeroHash, type JsonRpcPayload, type JsonRpcProvider } from "ethers";
import { testDouble } from "../../helpers/test-double.cts";
import { activity, collection, identity, nested, resolvePicks } from "../../../scripts/demo/curated/collection";
import { recipes, type Recipe } from "../../../scripts/demo/curated/recipes";
import { localOrigin, safeToRelease } from "../../../scripts/demo/curated/routes";
import { artwork } from "../../../scripts/demo/curated/artwork";
import { evidence, nextApproval } from "../../../scripts/demo/curated/trades";
import { CollectionProvider, matchCall, readRun, reconcile, save, type Operation } from "../../../scripts/demo/curated/journal";

test("curated slots retain their creator, exact address references and child-first execution order", () => {
  const ordered = collection([...recipes].reverse());
  assert(ordered.kind === "ok");
  assert.equal(ordered.value.length, 36);
  assert.equal(new Set(recipes.map(row => row.creator)).size, 8);
  assert(ordered.value.slice(0, 28).every(r => !nested(r)));
  assert(ordered.value.slice(28).every(nested));
  assert.equal(identity(ordered.value[0]).name, "FC @siliconvalley · AI Overlords");
  assert.equal(identity(recipes[4]).symbol, "FCMAG7");
  assert.equal(identity(recipes[35]).name, "FC @architect · Meme Museum");
  assert.equal(resolvePicks(recipes[9], new Map()).kind, "error");
  const zoo = resolvePicks(recipes[30], new Map());
  assert(zoo.kind === "ok");
  assert.equal(zoo.value[0].address, "0xb334eC47d648f1874f6DcA64706A5cC6cd5eCccc");
  const traders = new Set(recipes.flatMap(row => activity(row.id).purchases.map(p => p.buyer)));
  assert.deepEqual([...traders].sort(), [12, 17, 18]);
});

test("curated artwork is unique, content-addressed, served under the demo prefix and fits inline", () => {
  const hashes = new Set<string>();
  for (const recipe of recipes) {
    const result = artwork(recipe);
    assert(result.kind === "ok");
    const { image, bytes, sha256, metadataURI } = result.value;
    assert.match(image, /^\/demo-images\/[a-f0-9]{64}\.png$/);
    const file = readFileSync(join("frontend/public", image));
    assert.equal(file.length, bytes);
    assert.equal(createHash("sha256").update(file).digest("hex"), sha256);
    const metadata = JSON.parse(decodeURIComponent(metadataURI.slice("data:application/json,".length)));
    assert.deepEqual(metadata, { ...identity(recipe), image });
    assert(Buffer.byteLength(metadataURI) <= 2048);
    hashes.add(sha256);
  }
  assert.equal(hashes.size, 36);
});

test("curated validation blocks invalid weights, collisions, excessive depth and repeated direct assets", () => {
  const first = recipes[0];
  for (const changes of [
    { title: "FC @fake" }, { title: "x".repeat(50) }, { key: "FCMAG7" },
    { picks: first.picks.slice(1) }, { picks: [{ ...first.picks[0], bps: 5000 }, { ...first.picks[0], bps: 5000 }] },
    { picks: [{ kind: "child", key: first.key, bps: 10000 }] },
    { picks: [{ kind: "child", key: "WTF", bps: 10000 }] },
    { picks: [{ kind: "child", key: "NOTFOUND", bps: 10000 }] },
  ] satisfies Partial<Recipe>[]) assert.equal(collection([{ ...first, ...changes }, ...recipes.slice(1)]).kind, "error");
  assert.equal(collection([...recipes, { ...first, id: 37, key: "DIFFERENT" }]).kind, "error");
  const large = [1, 2, 3].map(id => ({ ...recipes[4], id, key: "L" + id, title: "Large " + id }));
  assert.deepEqual(collection([...large, { ...first, id: 4,
    picks: large.map(({ key }, i) => ({ kind: "child", key, bps: i ? 3000 : 4000 })) }]),
    { kind: "error", error: { key: first.key, reason: "TOO_MANY_LEGS" } });
});

test("only numeric IPv4 loopback origins are accepted by the local runner", () => {
  assert.equal(localOrigin("http://127.0.0.1:3000")?.port, "3000");
  for (const value of ["https://example.org", "http://127.0.0.1:3000@remote", "http://127.0.0.1:3000/other", undefined])
    assert.equal(localOrigin(value), undefined);
});

const account = "0x0000000000000000000000000000000000000001";
const vault = "0x0000000000000000000000000000000000000002";
const op: Operation = { state: "intent", kind: "deposit", nonce: 3, start: { number: 2, hash: ZeroHash },
  account, to: vault, vault, amount: "99", data: "0x1234", shares: "10", beforeUsdc: "100", beforeShares: "0",
  ...evidence({ fees: 3n }) };
const tx = { from: account, to: vault, nonce: 3, value: 0n, data: op.data, hash: "0x" + "11".repeat(32) };

test("an interrupted intent recovers only its canonical transaction and never resends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "curated-test-"));
  try {
    save(join(dir, "run.json"), { version: 1, identity: ZeroHash, instance: ZeroHash, start: op.start,
      baseline: [], routes: {}, exits: {}, registrations: {}, operations: { buy: op } });
    assert.deepEqual(readRun(dir)?.operations.buy, op);
    const reader = (nonce: number, data: string, status = 1) => testDouble<JsonRpcProvider>({
      getBlock: async () => ({ hash: ZeroHash, prefetchedTransactions: [tx] }),
      getTransaction: async () => ({ ...tx, data }),
      getTransactionReceipt: async () => ({ status, blockNumber: 3, blockHash: ZeroHash }),
      getTransactionCount: async () => nonce, getBlockNumber: async () => 3,
    });
    assert.equal((await reconcile(reader(4, op.data), op)).kind, "ok");
    assert.deepEqual(await reconcile(reader(3, op.data), op), { kind: "error", error: "PENDING" });
    assert.deepEqual(await reconcile(reader(4, "0x42"), op), { kind: "error", error: "CONFLICT" });
    assert.deepEqual(await reconcile(reader(4, op.data, 0), op), { kind: "error", error: "REVERTED" });
    const sent = { ...op, state: "sent", hash: tx.hash } as const;
    assert.equal((await reconcile(reader(4, op.data), sent)).kind, "ok");
    const rolledBack = { ...sent, state: "confirmed", mined: { number: 4, hash: ZeroHash } } as const;
    assert.deepEqual(await reconcile(testDouble<JsonRpcProvider>({ getBlockNumber: async () => 3 }), rolledBack),
      { kind: "error", error: "CONFLICT" });
    assert(!matchCall(op, { ...tx, value: 1n }));
    assert(!matchCall(op, { ...tx, from: vault }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a stopped curated run opens no new block but can still finish the one in flight", async () => {
  const sent: string[] = [];
  class Recorder extends CollectionProvider {
    override async _send(payload: JsonRpcPayload | JsonRpcPayload[]) {
      const calls = Array.isArray(payload) ? payload : [payload];
      sent.push(...calls.map(call => call.method));
      return calls.map(({ id }) => ({ id, result: true }));
    }
  }
  const rpc = new Recorder("http://127.0.0.1:1", 31337, { staticNetwork: true, batchStallTime: 0 });
  try {
    const stop = new AbortController();
    rpc.stop = stop.signal;
    await rpc.send("evm_setNextBlockTimestamp", [10]);
    await rpc.send("evm_setAutomine", [false]);
    stop.abort();
    // The block in flight: mine it, restore automining and read its receipts.
    for (const [method, params] of [["evm_mine", []], ["evm_setAutomine", [true]], ["eth_getTransactionReceipt", [tx.hash]]] as const)
      await rpc.send(method, [...params]);
    const finished = sent.length;
    await assert.rejects(rpc.send("evm_setNextBlockTimestamp", [11]), { name: "AbortError" });
    await assert.rejects(rpc.send("evm_setAutomine", [false]), { name: "AbortError" });
    assert.equal(finished, 5);
    assert.equal(sent.length, finished);
  } finally { rpc.destroy(); }
});

test("a second approval requires evidence that another purchase consumed the first", async () => {
  const first = { ...op, kind: "approval", state: "confirmed", hash: tx.hash, mined: op.start } as const;
  const claims = { "first-approve": first };
  assert.equal(nextApproval({}, "first", account, vault), "first-approve");
  assert.equal(nextApproval(claims, "first", account, vault), undefined);
  assert.equal(nextApproval({ ...claims, other: { ...op, nonce: 4 } }, "first", account, vault), undefined);
  assert.equal(nextApproval({ ...claims, other: { ...first, kind: "create", nonce: 4 } },
    "first", account, vault), "first-approve-3");
});

test("preview transport failures get a new read while economic failures are final", async () => {
  let calls = 0;
  assert.equal(await reviewRead(async () => {
    if (++calls === 1) throw Object.assign(new Error("cold preview"), { code: "UNAVAILABLE" });
    return "quoted";
  }), "quoted");
  await assert.rejects(reviewRead(async () => {
    calls++;
    throw Object.assign(new Error("sale failed"), { code: "SALE" });
  }), /sale failed/);
  assert.equal(calls, 3);
});

test("failed route lookups release a verifier claim only with evidence of no submission", () => {
  assert(safeToRelease({ status: "unavailable", reason: "INSUFFICIENT_LIQUIDITY" }));
  assert(safeToRelease({ status: "retry", reason: "RPC_FAILURE", submission: "not_attempted" }));
  assert(!safeToRelease({ status: "retry", reason: "RPC_FAILURE" }));
  assert(!safeToRelease({ status: "retry", reason: "BLOCK_REPLACED" }));
});
