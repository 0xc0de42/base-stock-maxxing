import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { stageMaintenance } from "../../../backend/src/catalog/maintenance.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { toBeHex } from "ethers";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import { decodeClankerLaunch, openClankerIndex, type IndexError, type IndexResult } from "../../../backend/src/catalog/indexer/index.ts";
import { startRouteSweep, type RouteReads } from "../../../backend/src/catalog/trading-routes/sweep.ts";
import { earliestDeploymentBlock } from "../../../backend/src/catalog/indexer/events.ts";
import { indexedFork } from "../../../backend/src/assets/indexedFork.ts";
import receipts from "./fixtures/clanker-logs.json" with { type: "json" };

function success<T>(result: IndexResult<T>): T {
  assert.equal(result.kind, "ok");
  return result.value;
}
const source = success(decodeClankerLaunch(receipts[0].log));
const block = { number: indexedFork.number + 1, hash: toBeHex(1, 32), timestamp: 100 };
const token = (n: number) => toBeHex(n, 20);
const launch = (n: number) => ({ ...source, token: token(n), logIndex: n });

function fixture(t: TestContext, count: number) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const index = success(openClankerIndex(":memory:", earliestDeploymentBlock));
  success(index.record(Array.from({ length: count }, (_, i) => launch(i + 1))));
  const probes: string[] = [];
  const errors: IndexError[] = [];
  const reads: RouteReads = {
    forkBlock: indexedFork.number,
    busy: () => false, registered: async () => ok(new Set<string>()),
    head: async () => ok(block),
    async probe(entry) { probes.push(entry.token); return ok(undefined); },
  };
  const sweep = startRouteSweep(index.reader, reads, error => errors.push(error));
  t.after(async () => {
    await sweep.stop();
    success(index.close());
  });
  async function tick(ms = 2000) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  return { ...sweep, index, reads, errors, probes, tick };
}

test("the sweep prioritizes exact then visible indexed launches and skips unverified, duplicate and post-fork hints", async t => {
  const f = fixture(t, 4);
  success(f.index.record([{ ...launch(5), blockNumber: indexedFork.number + 1 }]));
  f.prioritize([token(7), token(5), token(2), token(2)]);
  f.prioritize([token(1)], "exact");
  f.reads.busy = () => true;
  await f.tick();
  f.reads.busy = () => false;
  await f.tick(1999);
  assert.deepEqual(f.probes, []);
  await f.tick(1);
  assert.deepEqual(f.probes, [token(1)]);
  for (let i = 0; i < 5; i++) await f.tick();
  assert.deepEqual(f.probes, [1, 2, 4, 3].map(token));
  assert.deepEqual(f.candidates(), {
    block: some({ number: block.number, hash: block.hash }), addresses: [3, 4, 2, 1].map(token),
  });
  assert.deepEqual(f.errors, []);
});

test("only successful probes are promoted, transient retries back off and expire", async t => {
  const f = fixture(t, 3);
  f.reads.probe = async entry => {
    f.probes.push(entry.token);
    if (entry.token === token(3)) return err({ status: "retry", reason: "RPC_FAILURE" });
    if (entry.token === token(2)) return err({ status: "unavailable", reason: "SALE_FAILED" });
    return ok(undefined);
  };
  for (let i = 0; i < 5; i++) await f.tick();
  assert.deepEqual(f.probes, [3, 2, 1].map(token));
  assert.deepEqual(f.candidates().addresses, [token(1)]);
  await f.tick();
  assert.deepEqual(f.probes, [3, 2, 1, 3].map(token));
  await f.tick(30_000);
  await f.tick(30_000);
  assert.deepEqual(f.probes, [3, 2, 1, 3, 3].map(token));
  f.reads.busy = () => true;
  await f.tick(120_000);
  assert.deepEqual(f.candidates().addresses, []);
  f.reads.busy = () => false;
  await f.tick(60_000);
  assert.deepEqual(f.probes, [3, 2, 1, 3, 3, 3].map(token));
});

test("block replacement and an index rewind discard candidates including in-flight discoveries", async t => {
  const f = fixture(t, 2);
  await f.tick();
  await f.tick();
  const replacement = { ...block, hash: toBeHex(2, 32) };
  f.reads.head = async () => ok(replacement);
  await f.tick();
  assert.deepEqual(f.candidates(), {
    block: some({ number: replacement.number, hash: replacement.hash }), addresses: [token(2)],
  });
  f.reads.probe = async () => {
    success(f.index.rewind(source.blockNumber));
    return ok(undefined);
  };
  await f.tick();
  assert.deepEqual(f.candidates(), { block: none(), addresses: [] });
  assert.deepEqual(f.errors, [{ code: "STALE_REVISION" }]);
});

test("one pending discovery blocks overlapping probes and drains on shutdown", async t => {
  const f = fixture(t, 3);
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.reads.probe = async entry => {
    f.probes.push(entry.token);
    await gate;
    return ok(undefined);
  };
  await f.tick();
  await f.tick(20_000);
  assert.deepEqual(f.probes, [token(3)]);
  let stopped = false;
  const done = f.stop().then(() => { stopped = true; });
  await setImmediate();
  assert.equal(stopped, false);
  release();
  await done;
  await f.tick(20_000);
  assert.deepEqual(f.probes, [token(3)]);
  assert.deepEqual(f.candidates(), { block: none(), addresses: [] });
});

test("the sweep advances beyond the most recent launch page without dropping earlier successes", async t => {
  const f = fixture(t, 52);
  success(f.index.record(Array.from({ length: 100 }, (_, i) => ({ ...launch(i + 100), blockNumber: indexedFork.number + 1 }))));
  for (let i = 0; i < 52; i++) await f.tick();
  assert.deepEqual(f.probes, Array.from({ length: 52 }, (_, i) => token(52 - i)));
  assert.deepEqual(f.candidates().addresses, Array.from({ length: 52 }, (_, i) => token(i + 1)));
});


test("exact reads reach an old launch immediately and recheck liquidity after trades", async t => {
  const f = fixture(t, 350);
  let current = block;
  f.reads.head = async () => ok(current);
  const lookup = () => f.current([token(1)]);
  assert.deepEqual((await lookup()).addresses, [token(1)]);
  current = { ...block, number: block.number + 1, hash: toBeHex(2, 32) };
  f.reads.probe = async () => err({ status: "unavailable", reason: "INSUFFICIENT_LIQUIDITY" });
  assert.deepEqual((await lookup()).addresses, []);
  current = { ...block, number: block.number + 2, hash: toBeHex(3, 32) };
  f.reads.probe = async () => ok(undefined);
  assert.deepEqual((await lookup()).addresses, [token(1)]);
});

test("cold probes complete in the background and expire even on an unchanged head", async t => {
  const f = fixture(t, 1);
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.reads.probe = async () => { await gate; return ok(undefined); };
  const lookup = f.current([token(1)]);
  await setImmediate();
  f.reads.busy = () => true;
  await f.tick(3000);
  assert.deepEqual((await lookup).addresses, []);
  release();
  await setImmediate();
  assert.deepEqual((await f.current()).addresses, [token(1)]);
  await f.tick(120_000);
  assert.deepEqual((await f.current()).addresses, []);
});

test("a registered ticker match beyond the first three is checked first and still needs liquidity", async t => {
  const f = fixture(t, 37);
  const hints = Array.from({ length: 37 }, (_, i) => token(37 - i));
  const target = token(20);
  f.reads.registered = async () => ok(new Set([target]));
  const result = await f.current(hints);
  assert.deepEqual(f.probes, [target, token(37), token(36)]);
  assert(result.addresses.includes(target));
  f.reads.head = async () => ok({ ...block, hash: toBeHex(2, 32) });
  f.reads.probe = async () => err({ status: "unavailable", reason: "INSUFFICIENT_LIQUIDITY" });
  assert.deepEqual((await f.current(hints)).addresses, []);
});

test("stage defers background scans during concurrent reads and releases the slot on failure", async () => {
  const gate = stageMaintenance();
  const first = new ServerResponse(new IncomingMessage(new Socket()));
  const second = new ServerResponse(new IncomingMessage(new Socket()));
  const calls: string[] = [];
  const scan = async () => { calls.push("scan"); };
  gate.track(first);
  gate.track(second);
  first.emit("close");
  assert.equal(await gate.tryRun(scan), false);
  second.emit("close");
  const work = Promise.withResolvers<void>();
  const pending = gate.tryRun(() => work.promise);
  assert.equal(await gate.tryRun(scan), false);
  work.reject(new Error("provider disconnected"));
  await assert.rejects(pending, /provider disconnected/);
  assert.equal(await gate.tryRun(scan), true);
  assert.deepEqual(calls, ["scan"]);
});
