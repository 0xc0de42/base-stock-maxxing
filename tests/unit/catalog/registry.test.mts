import { test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { toBeHex, type AbstractProvider, type Log } from "ethers";
import { assetDestinationQuery, err, none, ok, some, type Result } from "@fusion/catalog-contracts";
import { testDouble } from "../../helpers/test-double.cts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { loadBackendEnv } from "../../../backend/src/config/env.js";
import { createRegistry } from "../../../backend/src/assets/registry.js";
import { createAssetCollection } from "../../../backend/src/assets/collection.js";
import { createIdentityReader } from "../../../backend/src/assets/registration.js";
import { decodeCandidate } from "../../../backend/src/catalog/providers.js";
import { BASE_CLANKER_DEPLOYMENTS } from "../../../packages/catalog-domain/src/clanker-deployments.js";

const factory = toBeHex(100, 20), topic = toBeHex(1000, 32);
const scope = { chainId: 8453 as const, deploymentId: factory };
const execution = { kind: "source-chain" as const };
/** A logged failure as its level, event and error message. */
function causes({ level, event, error }: Record<string, unknown>) {
  assert.ok(error && typeof error === "object" && "message" in error);
  return [level, event, error.message];
}
async function registryFile(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "fusion-registry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { file: join(dir, "registry.sqlite"), chainId: 31337 };
}
function chain(emitter = factory, logger = silentLogger) {
  const forks = new Map<number, number>();
  const hash = (n: number) => toBeHex(n + (forks.get(n) ?? 0), 32);
  const header = (n: number) => ({ number: n, hash: hash(n), timestamp: 100 + n });
  const ranges: [number, number][] = [];
  const bad = new Set<number>();
  let failing = false;
  const provider = testDouble<AbstractProvider>({
    async getBlock(n: number) { return header(n); },
    async getLogs({ fromBlock: start, toBlock: end }: { fromBlock: number; toBlock: number }) {
      ranges.push([start, end]);
      if (failing) throw new Error("Transient read failure");
      return [10, 12, 15].filter(n => n >= start && n <= end).flatMap(n => {
        const log = testDouble<Log>({ address: emitter, topics: [topic], blockNumber: n, transactionIndex: 0, index: 0, removed: false,
          transactionHash: hash(n + 100), blockHash: bad.has(n) ? hash(n + 1) : hash(n), data: hash(n) });
        return [log, log];
      });
    },
  });
  const reader = (storage?: { file: string; chainId: number }, decode = (data: string) => data) =>
    createRegistry(provider, { factory: emitter, deploymentBlock: 10, topic, decode: log => ok(decode(log.data)), logger, storage });
  return { reader, ranges, forks, hash, header, bad, fail: (value: boolean) => { failing = value; } };
}

test("registry deduplicates, skips covered ranges, retries gaps and rebuilds on restart", async () => {
  const c = chain(), read = c.reader();
  const [a, b] = await Promise.all([read(c.header(11)), read(c.header(11))]);
  assert.deepEqual(a, b);
  assert.equal(a.kind === "ok" && a.value.entries.length, 1);
  assert.deepEqual(c.ranges, [[10, 11]]);
  c.fail(true);
  assert.deepEqual(await read(c.header(13)), { kind: "error", error: { code: "RPC_UNAVAILABLE" } });
  c.fail(false);
  const caughtUp = await read(c.header(16));
  assert.equal(caughtUp.kind === "ok" && caughtUp.value.entries.length, 3);
  assert.deepEqual(await c.reader()(c.header(16)), caughtUp);
  assert.deepEqual(c.ranges, [[10, 11], [12, 13], [12, 16], [10, 16]]);
});

test("durable registry resumes each factory at the first gap and decodes stored creation logs again", async t => {
  const storage = await registryFile(t), c = chain(), old = chain(toBeHex(101, 20));
  const read = c.reader(storage);
  await read(c.header(11));
  await old.reader(storage)(old.header(15));
  c.fail(true);
  assert.deepEqual(await read(c.header(16)), { kind: "error", error: { code: "RPC_UNAVAILABLE" } });
  c.fail(false);
  const restored = await c.reader(storage, data => "decoded-" + data)(c.header(16));
  assert.equal(restored.kind, "ok");
  assert.deepEqual(restored.value.entries.map(entry => entry.value), [15, 12, 10].map(n => "decoded-" + c.hash(n)));
  assert.deepEqual(restored.value.entries[2].createdAtMs, { kind: "some", value: 110_000 });
  assert.deepEqual(c.ranges, [[10, 11], [12, 16], [12, 16]]);
  assert.equal((await old.reader(storage)(old.header(15))).kind, "ok");
  assert.deepEqual(old.ranges, [[10, 15]]);
  await c.reader({ ...storage, chainId: 8453 })(c.header(16));
  assert.deepEqual(c.ranges.at(-1), [10, 16]);
  const sameChain = { ...storage, instanceId: "other-fork" };
  const scans = c.ranges.length;
  await c.reader(sameChain)(c.header(16));
  await c.reader(sameChain)(c.header(16));
  assert.deepEqual(c.ranges.slice(scans), [[10, 16]]);
});

test("restart rewinds replaced registry checkpoints and drops orphaned entries before resuming", async t => {
  const storage = await registryFile(t), c = chain(), read = c.reader(storage);
  for (const height of [11, 13, 15]) await read(c.header(height));
  for (const height of [12, 13, 15]) c.forks.set(height, 500);
  const restored = await c.reader(storage)(c.header(16));
  assert.equal(restored.kind, "ok");
  assert.deepEqual(restored.value.entries.map(entry => entry.value), [c.hash(15), c.hash(12), c.hash(10)]);
  assert.deepEqual(await c.reader(storage)(c.header(16)), restored);
  assert.deepEqual(c.ranges, [[10, 11], [12, 13], [14, 15], [12, 16]]);
});

test("a malformed stored event invalidates its window and subsequent coverage", async t => {
  const { logger, lines } = recordedLog();
  const storage = await registryFile(t), c = chain(factory, logger), read = c.reader(storage);
  for (const height of [11, 13, 15]) await read(c.header(height));
  assert.deepEqual(lines, []);
  const db = new DatabaseSync(storage.file);
  try { db.exec("UPDATE registry SET payload=json_set(payload, '$.logs[0].data', 'malformed') WHERE start=12"); }
  finally { db.close(); }
  const restored = await c.reader(storage)(c.header(16));
  assert.equal(restored.kind, "ok");
  assert.deepEqual(restored.value.entries.map(entry => entry.value), [c.hash(15), c.hash(12), c.hash(10)]);
  assert.deepEqual(c.ranges.at(-1), [12, 16]);
  assert.deepEqual(lines, [{ level: "warn", event: "catalog.registry.replay", factory, code: "REGISTRY_INVALID" }]);
});

test("a registry database that can't be read or written fails the scan and logs the cause", async t => {
  const { logger, lines } = recordedLog();
  const storage = await registryFile(t), c = chain(factory, logger), read = c.reader(storage);
  assert.equal((await read(c.header(11))).kind, "ok");
  const db = new DatabaseSync(storage.file);
  try { db.exec("CREATE TRIGGER full BEFORE INSERT ON registry BEGIN SELECT RAISE(ABORT, 'disk full'); END"); }
  finally { db.close(); }
  assert.deepEqual(await read(c.header(13)), err({ code: "REGISTRY_STORAGE" }));
  const broken = await registryFile(t);
  await writeFile(broken.file, "not a database ".repeat(100));
  assert.deepEqual(await c.reader(broken)(c.header(11)), err({ code: "REGISTRY_STORAGE" }));
  assert.deepEqual(lines.map(causes), [["warn", "catalog.fusion.failed", "disk full"],
    ["warn", "catalog.fusion.failed", "file is not a database"]]);
});

test("registry subdivides saturated ranges and returns every registration above 20,000", async () => {
  const c = chain();
  const read = createRegistry(testDouble<AbstractProvider>({
    async getBlock(n: number) { return c.header(n); },
    async getLogs({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) {
      if (fromBlock !== toBlock) return Array.from({ length: 10_000 });
      return Array.from({ length: 6_667 }, (_, index) => testDouble<Log>({
        address: factory, topics: [topic], data: "0x", blockNumber: fromBlock,
        index, transactionIndex: 0, transactionHash: topic, blockHash: c.hash(fromBlock), removed: false,
      }));
    },
  }), { factory, deploymentBlock: 10, topic, decode: log => ok(log.blockNumber), logger: silentLogger });
  const result = await read(c.header(12));
  assert.equal(result.kind, "ok");
  assert.equal(result.value.enumeration, "complete");
  assert.equal(result.value.entries.length, 20_001);
});

test("registry rewinds to a surviving checkpoint and rejects stale interior logs", async () => {
  const c = chain(), read = c.reader();
  await read(c.header(11));
  await read(c.header(13));
  await read(c.header(15));
  c.forks.set(15, 500);
  c.forks.set(13, 500);
  c.forks.set(12, 500);
  c.bad.add(12);
  assert.deepEqual(await read(c.header(16)), { kind: "error", error: { code: "BLOCK_REPLACED" } });
  c.bad.clear();
  const result = await read(c.header(16));
  assert.deepEqual(c.ranges.slice(-2), [[12, 16], [12, 16]]);
  assert.deepEqual(result.kind === "ok" && result.value.entries.map(e => e.value), [c.hash(15), c.hash(12), c.hash(10)]);
});

test("a registration event that doesn't decode stops the scan before its window is saved, and a thrown cause is logged", async () => {
  const { logger, lines } = recordedLog();
  const header = { number: 10, hash: topic, timestamp: 100 };
  let decode = (): Result<string, { code: "RPC_INVALID_DATA" }> => err({ code: "RPC_INVALID_DATA" });
  const read = createRegistry(testDouble<AbstractProvider>({
    async getBlock() { return header; },
    async getLogs() { return [testDouble<Log>({ address: factory, topics: [topic], blockNumber: 10, index: 0,
      transactionIndex: 0, transactionHash: topic, blockHash: topic, removed: false, data: "0x" })]; },
  }), { factory, deploymentBlock: 10, topic, decode: () => decode(), logger });
  assert.deepEqual(await read(header), err({ code: "RPC_INVALID_DATA" }));
  assert.deepEqual(lines, []);
  decode = () => { throw new Error("data out-of-bounds"); };
  assert.deepEqual(await read(header), err({ code: "RPC_INVALID_DATA" }));
  assert.deepEqual(lines.map(causes), [["warn", "catalog.fusion.failed", "data out-of-bounds"]]);
  decode = () => ok(factory);
  const valid = await read(header);
  assert.equal(valid.kind, "ok");
  assert.deepEqual(valid.value.entries.map(entry => entry.value), [factory]);
});

test("registry rejects malformed transaction positions without advancing the checkpoint", async () => {
  const header = { number: 10, hash: topic, timestamp: 100 };
  let transactionIndex = -1;
  const read = createRegistry(testDouble<AbstractProvider>({
    async getBlock() { return header; },
    async getLogs() { return [testDouble<Log>({ address: factory, topics: [topic], blockNumber: 10, index: 0,
      transactionIndex, transactionHash: topic, blockHash: topic, removed: false, data: "0x" })]; },
  }), { factory, deploymentBlock: 10, topic, decode: () => ok(factory), logger: silentLogger });
  for (const invalid of [-1, 0.2, Number.MAX_SAFE_INTEGER + 1]) {
    transactionIndex = invalid;
    assert.deepEqual(await read(header), { kind: "error", error: { code: "RPC_INVALID_DATA" } });
  }
  transactionIndex = 0;
  const valid = await read(header);
  assert.equal(valid.kind, "ok");
  assert.equal(valid.value.entries.length, 1);
});

test("a previously blocked provider never delays the independent five-second registry refresh", async () => {
  let time = 1000, registryReads = 0, reads = 0;
  const gate = Promise.withResolvers<void>();
  const load = createAssetCollection([{ ...scope, execution, fusion: async () => {
    registryReads++;
    return ok({ rows: [], execution, fetchedAtMs: time, enumeration: "complete" });
  } }], async source => {
    reads++;
    if (source === "clanker") await gate.promise;
    return ok({ rows: [], next: none(), fetchedAtMs: time });
  }, { logger: silentLogger, now: () => time });
  const all = load({ scope });
  try {
    const independent = await Promise.race([load({ scope, sources: ["fusion"] }), new Promise<null>(resolve => setTimeout(() => resolve(null), 250))]);
    assert.equal(independent?.kind, "ok");
    time += 5_000;
    await load({ scope, sources: ["fusion"] });
    assert.equal(registryReads, 2);
    assert.equal(reads, 2);
  } finally { gate.resolve(); }
  assert.equal((await all).kind, "ok");
  assert.equal((await load({ scope, sources: ["clanker"] })).kind, "ok");
  assert.equal(reads, 2);
});

test("pending valuation preserves verified identity, skips invalid bindings and never reports zero backing", async () => {
  const read = createIdentityReader<string>(factory, silentLogger);
  const entries = [factory, toBeHex(5, 20)].map((value, i) => ({ value, id: String(i), blockNumber: 10, transactionIndex: i, logIndex: i, createdAtMs: none<number>() }));
  let calls = 0;
  const verify = async (address: string) => {
    calls++;
    if (address === factory) return err({ code: "RPC_INVALID_DATA" as const });
    return ok({ address, creator: factory, name: "Pending", symbol: "P" });
  };
  const result = await read(entries, execution, verify);
  assert.equal(result.partial, true);
  assert.equal(result.rows.length, 1);
  const [row] = result.rows;
  assert.equal(row.valuation.primary.status, "unavailable");
  assert.equal(row.extension.kind === "fusion" && row.extension.backing.status, "unavailable");
  assert.deepEqual(await read(entries, execution, verify), result);
  assert.equal(calls, 3);
  assert.deepEqual(await read([], execution, verify), { rows: [], partial: false });
});

test("exact lookup uses the provider address search and retains only scoped V0/V1 receipt locators", async () => {
  const deployment = BASE_CLANKER_DEPLOYMENTS.find(d => d.version === "v1");
  assert.ok(deployment);
  const candidate = (address: string) => {
    const value = decodeCandidate("clanker", { chain_id: 8453, factory_address: deployment.factory, type: deployment.type,
      contract_address: address, tx_hash: topic, name: "Candidate", symbol: "T" }, 20);
    assert.equal(value.kind, "ok");
    return value.value;
  };
  const requested = [toBeHex(10, 20), toBeHex(1, 20)];
  const calls: string[] = [];
  const read = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: 20 }) }],
    async (source, query) => {
      calls.push(query.search);
      return ok({ rows: [candidate(query.search), candidate(factory)], next: none(), fetchedAtMs: 20 });
    }, { logger: silentLogger, now: () => 20 });
  const result = await read({ scope, sources: ["clanker"], addresses: requested });
  assert.equal(result.kind, "ok");
  assert.deepEqual(calls, requested);
  assert.deepEqual(result.value.rows.map(r => r.identity.address.toLowerCase()), requested);
  assert.deepEqual(result.value.launchHints?.map(h => h.token.toLowerCase()), requested);
});

test("cached source observations become stale at their original deadline without another provider read", async () => {
  let time = 50_000, calls = 0;
  const token = toBeHex(7, 20);
  const candidate = decodeCandidate("clanker", { contract_address: token, chain_id: 8453, factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4",
    name: "Token", symbol: "T", related: { market: { priceUsd: 1 } } }, 1_000);
  assert.equal(candidate.kind, "ok");
  const read = createAssetCollection([{ ...scope, execution, fusion: async () => ok({ rows: [], execution, enumeration: "complete", fetchedAtMs: time }) }],
    async () => { calls++; return ok({ rows: [candidate.value], next: none(), fetchedAtMs: 1_000 }); }, { logger: silentLogger, now: () => time });
  const initial = await read({ scope, sources: ["clanker"] });
  assert.equal(initial.kind, "ok");
  assert.equal(initial.value.rows[0].valuation.primary.status, "available");
  time = 62_000;
  const later = await read({ scope, sources: ["clanker"] });
  assert.equal(later.kind, "ok");
  const price = later.value.rows[0].valuation.primary;
  assert.equal(price.status, "stale");
  assert.equal(price.context.fetchedAtMs, 1_000);
  assert.equal(calls, 1);
  assert.notEqual(initial.value.dataRevision, later.value.dataRevision);
});

test("incremental partial valuation retains earlier canonical rows with original observations and expires them independently", async () => {
  const { publicRegistry } = await import("../../../backend/src/assets/registration.js");
  const identities = createIdentityReader<string>(factory, silentLogger);
  const tokens = [toBeHex(7, 20), toBeHex(8, 20)];
  const image = { kind: "some" as const, value: "https://example.test/registered.png" };
  const identity = await identities(tokens.map((value, i) => ({ id: String(i), blockNumber: 10, transactionIndex: i, logIndex: i, createdAtMs: none<number>(), value })), execution,
    async address => ok({ address, name: "Basket", symbol: "B", creator: factory, image: address === tokens[1] ? image : none<string>() }));
  let time = 1_000, pass = 0;
  const read = publicRegistry(async (_signal, phase) => {
    if (phase === "registry") return ok({ rows: identity.rows, execution, enumeration: "complete", fetchedAtMs: time });
    const row = structuredClone(identity.rows[pass++ === 0 ? 0 : 1]);
    row.metadata.image = pass === 2 ? none<string>() : { kind: "some", value: "https://example.test/valued.png" };
    return ok({ rows: [row], execution, enumeration: "partial", fetchedAtMs: time });
  }, async () => true, { logger: silentLogger, now: () => time, intervalMs: 15_000 });
  const unpriced = await read();
  assert.equal(unpriced.kind, "ok");
  assert.deepEqual(unpriced.value.rows[1].metadata.image, image);
  await new Promise<void>(resolve => setImmediate(resolve));
  time += 15_000;
  await read();
  await new Promise<void>(resolve => setImmediate(resolve));
  const combined = await read();
  assert.equal(combined.kind, "ok");
  assert.deepEqual(combined.value.rows.map(row => row.metadata.image.kind), ["some", "some"]);
  time = 302_000;
  const expired = await read();
  assert.equal(expired.kind, "ok");
  assert.equal(expired.value.rows[0].metadata.image.kind, "none");
  assert.deepEqual(expired.value.rows[1].metadata.image, image);
});

test("registry advances a bounded partial history instead of dropping older windows", async () => {
  const c = chain(), read = c.reader();
  const head = c.header(150_000);
  const first = await read(head);
  assert.equal(first.kind, "ok");
  assert.equal(first.value.enumeration, "partial");
  assert.equal(c.ranges.length, 64);
  const second = await read(head);
  assert.equal(second.kind, "ok");
  assert.equal(second.value.enumeration, "complete");
  assert.equal(second.value.entries.length, 3);
  assert.equal(c.ranges[64][0], 128_010);
});

test("configured valuation cadence gives twenty seconds refresh allowance before canonical prices become stale", async () => {
  const { publicRegistry } = await import("../../../backend/src/assets/registration.js");
  const { projectFusion } = await import("../../../backend/src/assets/fusion.js");
  const example = parseEnv(readFileSync(".env.example", "utf8"));
  const cadence = (value: unknown) =>
    loadBackendEnv({ ...example, BASE_FORK_UPSTREAM_RPC_URL: undefined, FUSION_VALUATION_INTERVAL_MS: value });
  for (const [value, interval] of [["15000", 15_000], ["120000", 120_000]] as const) {
    const config = cadence(value);
    assert.equal(config.kind, "ok");
    assert.equal(config.value.FUSION_VALUATION_INTERVAL_MS, interval);
  }
  for (const invalid of [undefined, "14999", "120001", "1e5", "", 60_000])
    assert.deepEqual(cadence(invalid), { kind: "error", error: { code: "INVALID_SETTING", field: "FUSION_VALUATION_INTERVAL_MS" } });
  let time = 1_000, passes = 0;
  const gate = Promise.withResolvers<void>();
  const row = projectFusion({ address: factory, creator: factory, name: "Basket", symbol: "B", supply: 10n ** 18n,
    backing: { amount: 1_000_000n, valued: 1, total: 1 }, block: { number: 10, hash: topic, timestamp: 1 },
    fetchedAtMs: time, execution, deploymentId: factory });
  const pending = structuredClone(row);
  pending.valuation.primary = { status: "unavailable", reason: "not-reported" };
  const read = publicRegistry(async (_signal, phase) => {
    if (phase === "registry") return ok({ rows: [pending], execution, enumeration: "complete", fetchedAtMs: time });
    if (++passes > 1) await gate.promise;
    return ok({ rows: [row], execution, enumeration: "complete", fetchedAtMs: 1_000 });
  }, async () => true, { logger: silentLogger, now: () => time });
  try {
    await read();
    await new Promise<void>(resolve => setImmediate(resolve));
    time = 60_999;
    await read();
    assert.equal(passes, 1);
    time = 61_000;
    const refreshing = await read();
    assert.equal(passes, 2);
    assert.equal(refreshing.kind, "ok");
    assert.equal(refreshing.value.rows[0].valuation.primary.status, "available");
    time = 81_000;
    const boundary = await read();
    assert.equal(boundary.kind, "ok");
    assert.equal(boundary.value.rows[0].valuation.primary.status, "available");
    time++;
    const delayed = await read();
    assert.equal(delayed.kind, "ok");
    const price = delayed.value.rows[0].valuation.primary;
    assert.equal(price.status, "stale");
    assert.equal(price.context.fetchedAtMs, 1_000);
    time = 301_001;
    const expired = await read();
    assert.equal(expired.kind, "ok");
    assert.equal(expired.value.rows[0].valuation.primary.status, "unavailable");
  } finally { gate.resolve(); }
});

test("queued origin checks share one probe and start the freshness window on success", async () => {
  const { forkScopedCollection } = await import("../../../backend/src/assets/configured.js");
  let time = 0, polls = 0;
  const gate = Promise.withResolvers<void>();
  const read = forkScopedCollection({ chainId: 31337, deploymentBlock: 1, deploymentId: factory, originTimeoutMs: 15_000 }, async () => {
    polls++;
    await gate.promise;
    return some({ chainId: 31337n, number: 1, hash: topic });
  }, execution => async () => ok({ dataRevision: "fresh", rows: [], sources: [], createdAtMs: time, execution }), { logger: silentLogger, now: () => time });
  const requests = [read({ scope, sources: ["fusion"] }), read({ scope, sources: ["stocks"] })];
  time = 7_000;
  gate.resolve();
  for (const result of await Promise.all(requests)) assert.equal(result.kind, "ok");
  assert.equal(polls, 1);
  time = 12_000;
  assert.equal((await read({ scope })).kind, "ok");
  assert.equal(polls, 2);
});

test("failed origin checks block every source until reverified and reuse only the same fork", async () => {
  const { forkScopedCollection } = await import("../../../backend/src/assets/configured.js");
  let time = 0, readers = 0, published = 0;
  let hash: string | undefined = topic;
  const read = forkScopedCollection({ chainId: 31337, deploymentBlock: 1, deploymentId: factory, originTimeoutMs: 15_000 }, async () =>
    hash ? some({ chainId: 31337n, number: 1, hash }) : none(), execution => {
    const dataRevision = String(++readers);
    return async () => {
      published++;
      return ok({ dataRevision, rows: [], sources: [], createdAtMs: time, execution });
    };
  }, { logger: silentLogger, now: () => time });
  assert.equal((await read({ scope })).kind, "ok");
  time = 5_000;
  hash = undefined;
  const unavailable = await read({ scope });
  assert.equal(unavailable.kind, "error");
  assert.equal(unavailable.error.code, "ASSETS_UNAVAILABLE");
  assert.equal(published, 1);
  hash = topic;
  const recovered = await read({ scope });
  assert.equal(recovered.kind, "ok");
  assert.equal(recovered.value.dataRevision, "1");
  time = 10_000;
  hash = toBeHex(2, 32);
  const replaced = await read({ scope });
  assert.equal(replaced.kind, "ok");
  assert.equal(replaced.value.dataRevision, "2");
});

test("an origin check that throws logs its cause and publishes nothing", async () => {
  const { forkScopedCollection } = await import("../../../backend/src/assets/configured.js");
  const { logger, lines } = recordedLog();
  const read = forkScopedCollection({ chainId: 31337, deploymentBlock: 1, deploymentId: factory, originTimeoutMs: 15_000 },
    async () => { throw new Error("origin read failed"); }, () => assert.fail("no fork was verified"), { logger });
  const result = await read({ scope, sources: ["fusion"] });
  assert.equal(result.kind, "error");
  assert.equal(result.error.code, "ASSETS_UNAVAILABLE");
  assert.deepEqual(lines.map(causes), [["warn", "catalog.origin.failed", "origin read failed"]]);
});

test("a source that rejects is unavailable, logs its cause and leaves the other sources alone", async () => {
  const { logger, lines } = recordedLog();
  const read = createAssetCollection([{ ...scope, execution,
    approvedClanker: async () => { throw new Error("approved read failed"); },
    fusion: async () => { throw new Error("registry defect"); },
  }], async () => ok({ rows: [], next: none(), fetchedAtMs: 20 }), { logger, now: () => 20 });
  const all = await read({ scope });
  assert.equal(all.kind, "ok");
  assert.deepEqual(Object.fromEntries(all.value.sources.map(entry => [entry.source, entry.status])),
    { clanker: "healthy", fusion: "unavailable", stocks: "healthy" });
  assert.deepEqual(lines.map(causes).sort(), [
    ["error", "catalog.source.failed", "registry defect"],
    ["warn", "catalog.approved.failed", "approved read failed"],
  ]);
  assert.equal(lines.find(line => line.level === "error")?.source, "fusion");
});

test("a provider that rejects makes an exact lookup unavailable and logs its cause", async () => {
  const { logger, lines } = recordedLog();
  const read = createAssetCollection([{ ...scope, execution, fusion: async () => err({ code: "RPC_UNAVAILABLE" }) }],
    async () => { throw new Error("provider defect"); }, { logger, now: () => 20 });
  const result = await read({ scope, sources: ["clanker"], addresses: [toBeHex(1, 20)] });
  assert.equal(result.kind, "error");
  assert.equal(result.error.code, "ASSETS_UNAVAILABLE");
  assert.deepEqual(lines.map(causes), [["error", "catalog.source.failed", "provider defect"]]);
});

test("a provider row that fails normalization is counted and logged once per read", async () => {
  const candidate = decodeCandidate("clanker", { contract_address: toBeHex(7, 20), chain_id: 8453,
    factory_address: "0xE85A59c628F7d27878ACeB4bf3b35733630083a9", type: "clanker_v4", name: "Token", symbol: "T" }, 20);
  assert.equal(candidate.kind, "ok");
  const broken = structuredClone(candidate.value);
  broken.row.identity.address = "not an address";
  const { logger, lines } = recordedLog();
  const read = createAssetCollection([{ ...scope, execution, fusion: async () => err({ code: "RPC_UNAVAILABLE" }) }],
    async () => ok({ rows: [broken, candidate.value, broken], next: none(), fetchedAtMs: 20 }), { logger, now: () => 20 });
  const result = await read({ scope, sources: ["clanker"] });
  assert.equal(result.kind, "ok");
  assert.equal(result.value.rows.length, 1);
  assert.deepEqual(result.value.sources[0].reason, some("invalid-data"));
  assert.deepEqual(lines.map(({ level, event, source, count }) => ({ level, event, source, count })),
    [{ level: "warn", event: "catalog.rows.invalid", source: "clanker", count: 2 }]);
});

test("a registration that can't be verified stays pending and logs one line per pass", async () => {
  const { logger, lines } = recordedLog();
  const read = createIdentityReader<string>(factory, logger);
  const entries = [5, 6, 7].map((n, i) => ({ value: toBeHex(n, 20), id: String(i), blockNumber: 10, transactionIndex: i, logIndex: i, createdAtMs: none<number>() }));
  let failing = true;
  const verify = async (address: string) => {
    if (failing && address !== entries[0].value) throw new Error("identity read failed");
    return ok({ address, creator: factory, name: "Pending", symbol: "P" });
  };
  assert.deepEqual([(await read(entries, execution, verify)).rows.length, lines.map(causes), lines[0].count],
    [1, [["warn", "catalog.identity.unverified", "identity read failed"]], 2]);
  failing = false;
  assert.equal((await read(entries, execution, verify)).partial, false);
  assert.equal(lines.length, 1);
});

test("a warm registry read that rejects logs its cause and the job reschedules", async t => {
  const { activeRegistry } = await import("../../../backend/src/assets/configured.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { logger, lines } = recordedLog();
  let time = 0, reads = 0;
  const read = activeRegistry(async () => {
    if (++reads === 2) throw new Error("warm read failed");
    return err({ code: "UNSUPPORTED_DEPLOYMENT" });
  }, factory, { logger, now: () => time });
  await read({ scope, sources: ["fusion"] });
  for (const expected of [2, 3]) {
    time += 5_000;
    t.mock.timers.tick(5_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reads, expected);
  }
  assert.deepEqual(lines.map(causes), [["error", "catalog.registry.warm.failed", "warm read failed"]]);
});

test("a long provider-only read rechecks fork origin before publishing without a second caller", async () => {
  const { forkScopedCollection } = await import("../../../backend/src/assets/configured.js");
  let time = 0, hash = toBeHex(1, 32), polls = 0;
  const read = forkScopedCollection({ chainId: 31337, deploymentBlock: 1, deploymentId: factory, originTimeoutMs: 15_000 }, async () => {
    polls++; return some({ chainId: 31337n, number: 1, hash });
  }, execution => async () => {
    time = 10_000;
    hash = toBeHex(2, 32);
    return ok({ dataRevision: "old", rows: [], sources: [], createdAtMs: 0, execution });
  }, { logger: silentLogger, now: () => time });
  const result = await read({ scope, sources: ["stocks"] });
  assert.equal(polls, 2);
  assert.deepEqual(result, { kind: "error", error: { code: "STALE_CURSOR" } });
});

test("recent registration refresh cannot extend an old valuation through a subsequent RPC outage", async () => {
  const { projectFusion } = await import("../../../backend/src/assets/fusion.js");
  let time = 299_000, unavailable = false;
  const row = projectFusion({ address: factory, creator: factory, name: "Basket", symbol: "B", supply: 10n ** 18n,
    backing: { amount: 1_000_000n, valued: 1, total: 1 }, block: { number: 10, hash: topic, timestamp: 1 },
    fetchedAtMs: 1_000, execution, deploymentId: factory });
  const read = createAssetCollection([{ ...scope, execution, validateFusion: async () => true,
    fusion: async () => unavailable ? { kind: "error", error: { code: "RPC_UNAVAILABLE" } }
      : ok({ rows: [row], execution, enumeration: "complete", fetchedAtMs: time }),
  }], async () => ok({ rows: [], next: none(), fetchedAtMs: time }), { logger: silentLogger, now: () => time });
  await read({ scope, sources: ["fusion"] });
  time = 305_000;
  unavailable = true;
  const fallback = await read({ scope, sources: ["fusion"] });
  assert.equal(fallback.kind, "ok");
  assert.equal(fallback.value.rows.length, 1);
  assert.equal(fallback.value.rows[0].valuation.primary.status, "unavailable");
  assert.equal(fallback.value.sources[0].status, "stale");
});

test("a new registry head bypasses a canonical cache and queues the new share ahead of the viewport", async () => {
  const { publicRegistry } = await import("../../../backend/src/assets/registration.js");
  const { projectFusion } = await import("../../../backend/src/assets/fusion.js");
  const gate = Promise.withResolvers<void>();
  const priorities: string[][] = [];
  let height = 1;
  const registry = publicRegistry(async (_signal, phase, priority) => {
    const checkpoint = { number: height, hash: toBeHex(height, 32), timestamp: 10 };
    const rows = Array.from({ length: height }, (_, i) => projectFusion({
      address: toBeHex(i + 1, 20), creator: factory, name: "Basket", symbol: "B", supply: 10n ** 18n,
      backing: { amount: 1_000_000n, valued: 1, total: 1 }, block: checkpoint,
      fetchedAtMs: 10_000, execution, deploymentId: factory,
    }));
    if (phase === "metrics") {
      priorities.push([...(priority ?? [])]);
      await gate.promise;
    }
    return ok({ checkpoint, rows, execution, enumeration: "complete", fetchedAtMs: 10_000 });
  }, async () => true, { logger: silentLogger, now: () => 10_000 });
  const read = createAssetCollection([{ ...scope, execution, fusion: registry,
    validateFusion: async (value, requireHead) => !requireHead || value.checkpoint?.number === height,
  }], async () => ok({ rows: [], next: none(), fetchedAtMs: 10_000 }), { logger: silentLogger, now: () => 10_000 });
  try {
    const initial = await read({ scope, sources: ["fusion"] });
    assert.equal(initial.kind, "ok");
    height++;
    const visible = [toBeHex(1, 20)];
    const cached = await read({ scope, sources: ["fusion"], allowMissingClanker: false, registry: { visible } });
    assert.equal(cached.kind === "ok" && cached.value.rows.length, 1);
    const { createAssetLoadServiceV2 } = await import("../../../backend/src/assets/loadV2.js");
    const load = createAssetLoadServiceV2(read, { logger: silentLogger });
    const fresh = await load({ version: 2, kind: "query", query: assetDestinationQuery(scope, "discover") });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.kind === "query" && fresh.body.snapshot.pages[0].refs.length, 2);
    assert.equal(priorities.length, 1);
    gate.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(priorities[1], [toBeHex(2, 20), ...visible]);
    await read({ scope, sources: ["fusion"], allowMissingClanker: false, registry: { requireHead: true } });
    assert.equal(priorities.length, 2);
    height++;
    const lookup = await load({ version: 2, kind: "lookup", scope, addresses: [toBeHex(height, 20)] });
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.kind, "lookup");
    assert.equal(lookup.body.rows[0]?.identity.address, toBeHex(height, 20));
    height++;
    const refreshed = await load({ version: 2, kind: "refresh", query: assetDestinationQuery(scope, "discover"), anchors: [] });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.kind, "refresh");
    assert.equal(refreshed.body.snapshot.pages[0].refs.length, height);
  } finally { gate.resolve(); }
});
