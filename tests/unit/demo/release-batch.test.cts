import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { JsonRpcProvider } from "ethers";
import { err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import {
  NAME_LIMIT, SYMBOL_LIMIT, batchName, batchSymbol, curatedIdentity, originalIdentity, prefixCollision, releaseNaming, releaseTag,
  type Naming,
} from "../../../scripts/demo/batch/naming";
import {
  batchJournalSchema, batchPaths, failureCode, recordComplete, recordOriginals, recordTopUp, reserveBatch, resumeBatch,
  type TopUpEvidence,
} from "../../../scripts/demo/batch/journal";
import { topUpPlan } from "../../../scripts/demo/batch/top-up";
import { batchEndpoint, STAGING_APP_ORIGIN } from "../../../scripts/demo/batch/endpoints";
import { namedSlot } from "../../../scripts/demo/batch/slots";
import { runBatch, type BatchDependencies } from "../../../scripts/demo/batch/driver";
import { createLocalRpcQueue } from "../../../scripts/demo/local-rpc.cts";
import { holdRunLock } from "../../../scripts/demo/run-lock";
import { indexedSlot } from "../../../scripts/demo/showcase";
import { demoPortfolio } from "../../../scripts/demo/portfolio";
import { identity, collection } from "../../../scripts/demo/curated/collection";
import { artwork } from "../../../scripts/demo/curated/artwork";
import { recipes } from "../../../scripts/demo/curated/recipes";
import type { Address } from "../../../frontend/src/fusion/live/types";

const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const other = "a1b2ffffffffffffffffffffffffffffffffffff";
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
function byKey(key: string) {
  const row = recipes.find(recipe => recipe.key === key);
  assert(row, "missing recipe " + key);
  return row;
}
function release(value = sha): Extract<Naming, { kind: "release" }> {
  const naming = releaseNaming(value, 96);
  assert(naming.kind === "ok" && naming.value.kind === "release");
  return naming.value;
}

test("release tags accept only full lowercase commit SHAs", () => {
  assert.deepEqual(releaseTag(sha), { kind: "ok", value: { sha, prefix: "A1B2", short: "a1b2c3d" } });
  for (const value of [sha.toUpperCase(), sha.slice(0, 39), sha + "0", undefined, 42])
    assert.deepEqual(releaseTag(value), { kind: "error", error: "INVALID_RELEASE_SHA" });
  assert.equal(releaseNaming(sha, 1).kind, "error");
  assert.equal(releaseNaming(sha, 1260).kind, "error", "96 + 36 must fit two base-36 digits; 1260 + 36 does not");
  assert.equal(releaseNaming(sha, 1259).kind, "ok");
});

test("batch symbols are D<sha4><serial>, seven characters and distinct from fresh symbols", () => {
  const { tag } = release();
  assert.deepEqual(batchSymbol(tag, 1), { kind: "ok", value: "DA1B201" });
  assert.deepEqual(batchSymbol(tag, 132), { kind: "ok", value: "DA1B23O" });
  assert.deepEqual(batchSymbol(tag, 1295), { kind: "ok", value: "DA1B2ZZ" });
  for (const serial of [0, 1296, 1.5]) assert.deepEqual(batchSymbol(tag, serial), { kind: "error", error: "INVALID_BATCH_SERIAL" });
  const fresh = new Set(Array.from({ length: 96 }, (_, i) => demoPortfolio(i, 96).form.symbol));
  const naming = release();
  const symbols = [
    ...Array.from({ length: 96 }, (_, i) => namedSlot(naming, i, demoPortfolio(i, 96))),
  ].map(result => { assert(result.kind === "ok"); return result.value.form.symbol; });
  const curated = recipes.map(row => identity(row, naming).symbol);
  const all = [...symbols, ...curated];
  assert.equal(new Set(all).size, 113);
  assert(all.every(symbol => symbol.length === 7 && symbol.length <= SYMBOL_LIMIT && !fresh.has(symbol) && !symbol.startsWith("FC")));
  assert.deepEqual(curated.slice(-4), ["DA1B237", "DA1B23B", "DA1B23C", "DA1B23E"]);
  assert(!all.includes("DA1B22U"), "retired recipe 6 leaves a gap");
  assert.equal(curated[0], "DA1B22P", "curated serials follow the 96 originals by recipe id (97 = 2P)");
});

test("batch names carry the release suffix and stay within the factory name limit", () => {
  const naming = release();
  assert.equal(batchName("Core Pair 1", naming.tag), "Core Pair 1 · ra1b2c3d");
  const names = recipes.map(row => identity(row, naming).name);
  assert(names.every(name => name.endsWith(" · ra1b2c3d") && name.length <= NAME_LIMIT && Buffer.byteLength(name) <= 100));
  // The one curated name that would overflow is shortened deterministically.
  assert.equal(identity(byKey("WATCH"), naming).name, "FC @contrarian · Surveillance Capitali… · ra1b2c3d");
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, 17);
  const original = originalIdentity(naming, 5, { name: "Equal Basket 1", symbol: "D0006" });
  assert.deepEqual(original, { kind: "ok", value: { name: "Equal Basket 1 · ra1b2c3d", symbol: "DA1B206" } });
  assert.equal(originalIdentity(naming, 96, { name: "x", symbol: "y" }).kind, "error");
  assert.equal(curatedIdentity(naming, 37, { name: "x", symbol: "y" }).kind, "error");
});

test("fresh naming leaves the original and curated identities unchanged", () => {
  const fresh: Naming = { kind: "fresh" };
  const slot = demoPortfolio(0, 96);
  const named = namedSlot(fresh, 0, slot);
  assert(named.kind === "ok");
  assert.deepEqual(named.value, slot);
  assert.deepEqual(identity(byKey("STACK"), fresh), identity(byKey("STACK")));
  assert.equal(identity(byKey("STACK")).description, "Fusion Curated · Static launch weights · FCOVERLORD 45%, FCRAM 35%, AMZNc 20%");
  assert.equal(collection(recipes).kind, "ok");
});

test("batch identities keep showcase and curated child references to the same batch", () => {
  const naming = release();
  const children = new Map<string, Address>([["D0001", "0x0000000000000000000000000000000000000011"],
    ["D0002", "0x0000000000000000000000000000000000000022"]]);
  const parent = namedSlot(naming, 2, indexedSlot(2, 96, children));
  assert(parent.kind === "ok");
  assert.equal(parent.value.form.name, "Tech Basket of Baskets · ra1b2c3d");
  assert.equal(parent.value.form.symbol, "DA1B203");
  assert.deepEqual(parent.value.form.picks, indexedSlot(2, 96, children).form.picks);
  const stack = byKey("STACK");
  const overlord = identity(byKey("OVERLORD"), naming).symbol;
  assert.match(identity(stack, naming).description, new RegExp("· " + overlord + " 45%, "));
  // Artwork is still found by recipe; its metadata names the batch identity.
  const art = artwork(stack, naming);
  assert(art.kind === "ok");
  const metadata = JSON.parse(decodeURIComponent(art.value.metadataURI.slice("data:application/json,".length)));
  assert.equal(metadata.symbol, identity(stack, naming).symbol);
  assert.equal(art.value.sha256, (() => { const fresh = artwork(stack); assert(fresh.kind === "ok"); return fresh.value.sha256; })());
});

test("commits sharing four leading hex digits are rejected before any batch write", () => {
  const { tag } = release();
  assert.deepEqual(prefixCollision(tag, [sha, "ffff" + sha.slice(4)]), { kind: "ok", value: undefined });
  assert.deepEqual(prefixCollision(tag, [other]), { kind: "error", error: "BATCH_SYMBOL_COLLISION" });
});

const start = { number: 100, hash: hash(100) };
const evidence: TopUpEvidence = { block: { number: 101, hash: hash(101) }, receipts: [],
  wallets: [{ index: 2, address: "0x" + "2".repeat(40), usdcMinted: "5", ethSet: null }] };

test("journal phases resume in order and reject another commit or scenario", () => {
  const { tag } = release();
  const request = { tag, originals: 96 };
  assert.deepEqual(resumeBatch(none(), request), { kind: "ok", value: { kind: "reserve" } });
  const reserved = reserveBatch(request, start, new Date("2026-12-22T00:00:00.000Z"));
  assert.equal(reserved.symbolPrefix, "DA1B2");
  assert.equal(reserved.curated, 17);
  assert.deepEqual(resumeBatch(some({ ...reserved, fingerprint: hash(0) }), request),
    err("BATCH_JOURNAL_MISMATCH"), "a changed set with the same count must not resume");
  assert.equal(reserved.nameSuffix, " · ra1b2c3d");
  const funded = recordTopUp(reserved, evidence);
  const originals = recordOriginals(funded, { number: 150, hash: hash(150) });
  const complete = recordComplete(originals, { number: 200, hash: hash(200) }, new Date("2026-12-22T01:00:00.000Z"));
  const kinds = [reserved, funded, originals, complete].map(journal => {
    const step = resumeBatch(some(JSON.parse(JSON.stringify(journal))), request);
    assert(step.kind === "ok");
    return step.value.kind;
  });
  assert.deepEqual(kinds, ["top-up", "originals", "curated", "done"]);
  assert.equal(batchJournalSchema.safeParse(complete).success, true);
  assert.deepEqual(resumeBatch(some({ ...reserved, sha: other }), request), { kind: "error", error: "BATCH_JOURNAL_MISMATCH" });
  assert.deepEqual(resumeBatch(some({ ...reserved, originals: 3 }), request), { kind: "error", error: "BATCH_JOURNAL_MISMATCH" });
  // A complete phase without its end evidence is not a complete batch.
  assert.deepEqual(resumeBatch(some({ ...originals, phase: "complete" }), request), { kind: "error", error: "BATCH_JOURNAL_INVALID" });
  assert.deepEqual(batchPaths("/demo", sha).population, "/demo/batches/" + sha + "/population");
});

test("top-up restores only deficits and never withdraws", () => {
  const plan = topUpPlan([
    { index: 0, address: "a", usdc: 10n, eth: 5n },
    { index: 1, address: "b", usdc: 100n, eth: 50n },
    { index: 2, address: "c", usdc: 200n, eth: 0n },
  ], { usdc: 100n, eth: 50n });
  assert.deepEqual(plan, [
    { index: 0, address: "a", usdcMint: 90n, ethSet: 50n },
    { index: 1, address: "b", usdcMint: 0n, ethSet: null },
    { index: 2, address: "c", usdcMint: 0n, ethSet: 50n },
  ]);
});

test("batch endpoints accept loopback presets and only the configured staging alias", () => {
  const local = { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" };
  const accepted = batchEndpoint(local);
  assert(accepted.kind === "ok" && accepted.value.kind === "local");
  assert.equal(accepted.value.wallet, "http://127.0.0.1:8545");
  const staging = { ...local, ENV: "STAGING", APP_ENV: "stage", FRONTEND_URL: STAGING_APP_ORIGIN, DEMO_WALLET_RPC_ORIGIN: "https://rpc-stg.example.com" };
  const remote = batchEndpoint(staging);
  assert(remote.kind === "ok" && remote.value.kind === "staging");
  assert.equal(remote.value.wallet, "https://rpc-stg.example.com");
  assert.equal(remote.value.rpc, "http://127.0.0.1:8545", "submissions are paused at the private RPC, never at the public one");
  for (const env of [
    { ...local, FRONTEND_URL: "http://localhost:34177" },
    { ...local, RPC_URL: "https://rpc.example.com" },
    { ...local, DEMO_WALLET_RPC_ORIGIN: "https://rpc-stg.example.com" },
    { ...staging, FRONTEND_URL: "https://evil.example.com" },
    { ...staging, DEMO_WALLET_RPC_ORIGIN: "http://rpc-stg.example.com" },
    { ...staging, DEMO_WALLET_RPC_ORIGIN: "https://rpc-stg.example.com/path" },
    { ...staging, APP_ENV: "dev" },
  ]) assert.deepEqual(batchEndpoint(env), { kind: "error", error: "BATCH_ENDPOINT_INVALID" });
});

test("failure codes never carry raw messages", () => {
  assert.equal(failureCode(new Error("fetch https://key@rpc failed")), "BATCH_STEP_FAILED");
  assert.equal(failureCode(Object.assign(new Error("x"), { code: "BATCH_FORK_CHANGED" })), "BATCH_FORK_CHANGED");
  assert.equal(failureCode("lowercase"), "BATCH_STEP_FAILED");
});

function fakeChain() {
  let tip = 100, instance = 1, fork = 0;
  const provider = {
    async getBlock(tag: number | string) {
      const number = tag === "latest" ? tip : Number(tag);
      return number <= tip ? { number, hash: hash(number + fork) } : null;
    },
    async send(method: string) {
      assert.equal(method, "anvil_metadata");
      return { instanceId: hash(instance) };
    },
  };
  return { provider: provider as unknown as JsonRpcProvider, mine: (n: number) => { tip += n; },
    restart: () => { instance++; }, replace: () => { fork = 5000; } };
}

test("a batch runs each phase once per SHA and a rerun resumes without duplicating launches", async () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-batch-"));
  const saved = { ...process.env };
  Object.assign(process.env, { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" });
  delete process.env.ENV;
  delete process.env.DEMO_WALLET_RPC_ORIGIN;
  try {
    const chain = fakeChain();
    const calls: string[] = [];
    let failCurated = true;
    let topUps = 0;
    const stops: string[] = [];
    const report = { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } as const;
    const deps = {
      provider: chain.provider, root, sha, originals: 96, images: "/app/frontend/config/demo-images.json",
      curatedBundle: "curated.cjs", retryDelayMs: 0, now: () => new Date("2026-12-22T00:00:00.000Z"),
      async topUp() { topUps++; chain.mine(1); return evidence; },
      async manifest(stop: Option<string>) {
        assert(existsSync(batchPaths(root, sha).lock), "the manifest is recorded while the batch lock is held");
        stops.push(stop.kind === "some" ? stop.value : "none");
        return report;
      },
      async run(file: string, args: string[]) {
        calls.push([file, ...args].join(" "));
        chain.mine(10);
        if (file === "curated.cjs" && args[0] === "seed") {
          // The curated runner journals its run before failing part-way.
          mkdirSync(batchPaths(root, sha).curatedRun, { recursive: true });
          writeFileSync(join(batchPaths(root, sha).curatedRun, "run.json"), "{}");
          if (failCurated) return err("failed" as const);
        }
        return ok(undefined);
      },
    };
    const first = await runBatch(deps);
    assert.deepEqual(first, { check: "demo-batch", status: "failed", sha, phase: "originals", code: "BATCH_CURATED_FAILED", manifest: report });
    assert.deepEqual(stops, ["BATCH_CURATED_FAILED"], "a batch that stops early records a partial manifest with its code");
    assert.equal(topUps, 1);
    assert.equal(calls.length, 2);
    assert.match(calls[0], new RegExp("^node_modules/.cache/fusion-demo/bot.cjs --run --seed --batch " + sha +
      " --since 100 --state " + join(root, "batches", sha, "population") + " --history 96 --live-count 0 --images "));
    assert.equal(calls[1], "curated.cjs seed --batch " + sha + " --originals 96");
    assert.equal(existsSync(batchPaths(root, sha).lock), false, "the lock is released after a failure");

    failCurated = false;
    const second = await runBatch(deps);
    assert.deepEqual(second, { check: "demo-batch", status: "complete", sha, resumed: true, start: 100, end: 131, manifest: report });
    assert.deepEqual(stops.slice(1), ["none"]);
    assert.equal(topUps, 1, "a resumed batch does not top up again after funding was journaled");
    assert.deepEqual(calls.slice(2), ["curated.cjs add --batch " + sha + " --originals 96"],
      "originals are not rerun; curated resumes its journal");

    const third = await runBatch(deps);
    assert.equal(third.status, "complete");
    assert.equal(calls.length, 3, "a completed SHA performs no writes");
    const journal = batchJournalSchema.parse(JSON.parse(readFileSync(batchPaths(root, sha).journal, "utf8")));
    assert.equal(journal.phase, "complete");

    // A different commit with the same symbol prefix is refused before reservation.
    const collision = await runBatch({ ...deps, sha: other });
    assert.deepEqual(collision, { check: "demo-batch", status: "failed", sha: other, phase: "unreserved", code: "BATCH_SYMBOL_COLLISION",
      manifest: { status: "unavailable", code: "BATCH_NOT_RESERVED" } });
    assert.equal(stops.length, 3, "an unreserved batch has no manifest");
    assert.equal(existsSync(join(root, "batches", other)), false);
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unfinished legacy batch or changed recipe set pauses before funding or launching", async t => {
  const root = mkdtempSync(join(tmpdir(), "fusion-batch-"));
  const saved = { ...process.env };
  t.after(() => { process.env = saved; rmSync(root, { recursive: true, force: true }); });
  Object.assign(process.env, { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" });
  delete process.env.ENV;
  delete process.env.DEMO_WALLET_RPC_ORIGIN;
  const { tag } = release();
  const reserved = reserveBatch({ tag, originals: 96 }, start, new Date());
  const paths = batchPaths(root, sha);
  mkdirSync(paths.dir, { recursive: true });
  const unexpected = async () => assert.fail("legacy batch must remain read-only");
  for (const journal of [
    { ...reserved, version: 1, curated: 36, fingerprint: undefined },
    { ...reserved, fingerprint: hash(0) },
    { ...reserved, curated: 16 },
  ]) {
    const raw = JSON.stringify(journal);
    writeFileSync(paths.journal, raw);
    const result = await runBatch({ provider: fakeChain().provider, root, sha, originals: 96,
      images: undefined, curatedBundle: "curated.cjs", retryDelayMs: 0, now: () => new Date(),
      manifest: unexpected, topUp: unexpected, run: unexpected });
    assert(result.status === "failed" && result.code === "BATCH_JOURNAL_MISMATCH");
    assert.equal(readFileSync(paths.journal, "utf8"), raw);
  }
});

test("a stopped batch starts nothing more, removes its lock and resumes in the next run", async () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-batch-"));
  const saved = { ...process.env };
  Object.assign(process.env, { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" });
  delete process.env.ENV;
  delete process.env.DEMO_WALLET_RPC_ORIGIN;
  try {
    const paths = batchPaths(root, sha);
    const report = { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } as const;
    const calls: string[] = [];
    let interrupt = "originals", ending: "stopped" | "completed" = "stopped";
    const deps: BatchDependencies = { provider: fakeChain().provider, root, sha, originals: 96, images: undefined, curatedBundle: "curated.cjs", retryDelayMs: 0,
      now: () => new Date(), async manifest() { return report; }, async topUp() { return evidence; },
      async run(file, args, control) {
        const step = file === "curated.cjs" ? args[0] : "originals";
        calls.push(step);
        if (step !== interrupt) return ok(undefined);
        process.emit("SIGTERM");
        assert.equal(control.signal.aborted, true, "the signal is passed to the child");
        assert.equal(existsSync(paths.lock), true, "the lock is held until the child has ended");
        return ending === "stopped" ? err("stopped" as const) : ok(undefined);
      } };
    const stopped = { check: "demo-batch", status: "failed", sha, code: "BATCH_INTERRUPTED", manifest: report };
    assert.deepEqual(await runBatch(deps), { ...stopped, phase: "funded" });
    assert.deepEqual(calls, ["originals"]);
    assert.equal(existsSync(paths.lock), false);

    // The child had finished its work when the signal arrived: its phase counts, and the next step does not start.
    ending = "completed";
    assert.deepEqual(await runBatch(deps), { ...stopped, phase: "originals" });
    assert.deepEqual(calls.slice(1), ["originals"]);
    assert.equal(existsSync(paths.lock), false);

    interrupt = "none";
    assert.equal((await runBatch(deps)).status, "complete");
    assert.deepEqual(calls.slice(2), ["seed"]);
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("an interrupted step continues from its journal, at most three attempts, and never on a changed fork", async t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  Object.assign(process.env, { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" });
  delete process.env.ENV;
  delete process.env.DEMO_WALLET_RPC_ORIGIN;
  const report = { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } as const;
  type Attempt = "interrupted" | "failed" | "completed" | "APP_BLOCK_UNAVAILABLE" | "APP_FORK_MISMATCH";
  /** Runners that journal 40 launches per attempt, and skip the ones their journal already holds. */
  function batch(plan: { originals: Attempt[]; curated?: Attempt[] }, between: (chain: ReturnType<typeof fakeChain>) => void = () => {}) {
    const root = mkdtempSync(join(tmpdir(), "fusion-batch-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const chain = fakeChain(), calls: string[] = [], launches: string[] = [];
    const attempts: Record<string, Attempt[]> = { originals: [...plan.originals], curated: [...plan.curated ?? []] };
    const run = () => runBatch({ provider: chain.provider, root, sha, originals: 96, images: undefined, curatedBundle: "curated.cjs",
      retryDelayMs: 0, now: () => new Date(), async manifest() { return report; }, async topUp() { return evidence; },
      async run(file, args) {
        const mode = file === "curated.cjs" ? args[0] : "originals";
        calls.push(mode);
        const cohort = mode === "originals" ? mode : "curated";
        if (mode === "seed") {
          mkdirSync(batchPaths(root, sha).curatedRun, { recursive: true });
          writeFileSync(join(batchPaths(root, sha).curatedRun, "run.json"), "{}");
        }
        const ending = attempts[cohort].shift() ?? "completed";
        const journaled = launches.filter(launch => launch.startsWith(cohort)).length, size = cohort === "originals" ? 96 : 17;
        const next = ending === "completed" ? size : Math.min(size, journaled + 40);
        for (let i = journaled; i < next; i++) launches.push(cohort + i);
        chain.mine(1);
        if (ending === "completed") return ok(undefined);
        between(chain);
        return err(ending);
      } });
    return { run, calls, launches };
  }
  const failure = { check: "demo-batch", status: "failed", sha, manifest: report };

  const resumed = batch({ originals: ["interrupted", "interrupted"], curated: ["interrupted"] });
  assert.equal((await resumed.run()).status, "complete");
  assert.deepEqual(resumed.calls, ["originals", "originals", "originals", "seed", "add"]);
  assert.equal(resumed.launches.length, 113);
  assert.equal(new Set(resumed.launches).size, 113, "no launch is repeated");
  assert.equal((await resumed.run()).status, "complete");
  assert.equal(resumed.calls.length, 5, "a finished batch adds nothing");

  const transient = batch({ originals: ["APP_BLOCK_UNAVAILABLE"], curated: ["APP_BLOCK_UNAVAILABLE"] });
  assert.equal((await transient.run()).status, "complete");
  assert.equal(new Set(transient.launches).size, 113);
  const unreadable = batch({ originals: Array(3).fill("APP_BLOCK_UNAVAILABLE") });
  assert.deepEqual(await unreadable.run(), { ...failure, phase: "funded", code: "APP_BLOCK_UNAVAILABLE" });
  const conflict = batch({ originals: ["APP_FORK_MISMATCH"] });
  assert.deepEqual(await conflict.run(), { ...failure, phase: "funded", code: "APP_FORK_MISMATCH" });
  assert.deepEqual(conflict.calls, ["originals"]);

  const exhausted = batch({ originals: ["interrupted", "interrupted", "interrupted", "completed"] });
  assert.deepEqual(await exhausted.run(), { ...failure, phase: "funded", code: "BATCH_ORIGINALS_FAILED" });
  assert.deepEqual(exhausted.calls, ["originals", "originals", "originals"]);

  const final = batch({ originals: ["interrupted", "failed", "completed"] });
  assert.deepEqual(await final.run(), { ...failure, phase: "funded", code: "BATCH_ORIGINALS_FAILED" });
  assert.deepEqual(final.calls, ["originals", "originals"], "a runner that refuses its journal is not started again");

  const replaced = batch({ originals: ["interrupted"] }, chain => chain.replace());
  assert.deepEqual(await replaced.run(), { ...failure, phase: "funded", code: "BATCH_FORK_CHANGED",
    manifest: { status: "unavailable", code: "BATCH_FORK_CHANGED" } });
  assert.deepEqual(replaced.calls, ["originals"]);

  const restarted = batch({ originals: ["interrupted"] }, chain => chain.restart());
  assert.deepEqual(await restarted.run(), { ...failure, phase: "funded", code: "BATCH_ORIGINALS_FAILED" });
  assert.deepEqual(restarted.calls, ["originals"], "a restarted Anvil may have lost blocks");

  const stopped = batch({ originals: ["interrupted"] }, () => { process.emit("SIGTERM"); });
  assert.deepEqual(await stopped.run(), { ...failure, phase: "funded", code: "BATCH_INTERRUPTED" });
  assert.deepEqual(stopped.calls, ["originals"], "a stopped batch does not retry");
});

/** The staging environment, with the real private queue server where the batch expects Anvil's. */
async function staging(t: test.TestContext) {
  const queue = createLocalRpcQueue(1, { postWriteDelayMs: 0, readConcurrency: 1 });
  const root = mkdtempSync(join(tmpdir(), "fusion-batch-")), saved = { ...process.env };
  let holds = 0;
  queue.server.on("request", () => { holds++; });
  queue.server.listen(0, "127.0.0.1");
  await once(queue.server, "listening");
  t.after(() => {
    process.env = saved;
    queue.server.close();
    queue.server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  });
  const address = queue.server.address();
  assert(address && typeof address !== "string");
  Object.assign(process.env, { ENV: "STAGING", APP_ENV: "stage", RPC_URL: "http://127.0.0.1:" + address.port,
    FRONTEND_URL: STAGING_APP_ORIGIN, DEMO_WALLET_RPC_ORIGIN: "https://rpc-stg.example.com" });
  const open = () => {
    const admitted = queue.walletGate.admit();
    if (admitted.kind === "some") admitted.value();
    return admitted.kind === "some";
  };
  const report = { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } as const;
  const writes: string[] = [];
  const deps: BatchDependencies = { provider: fakeChain().provider, root, sha, originals: 96, images: undefined, curatedBundle: "curated.cjs",
    retryDelayMs: 0, now: () => new Date(), async manifest() { return report; },
    async topUp() { assert.equal(open(), false); writes.push("top-up"); return evidence; },
    async run(file) { assert.equal(open(), false); writes.push(file === "curated.cjs" ? "curated" : "originals"); return ok(undefined); } };
  return { queue, root, deps, writes, report, open, holds: () => holds, async reopened() {
    for (let attempt = 0; !open(); attempt++) {
      assert(attempt < 500, "public submissions are open again");
      await delay(10);
    }
  } };
}

test("a staging batch pauses public submissions from before its first write until its last phase ends", async t => {
  const f = await staging(t);
  const inFlight = f.queue.walletGate.admit();
  assert(inFlight.kind === "some");
  const arrived = once(f.queue.server, "request");
  const first = runBatch({ ...f.deps, async run() { f.writes.push("originals"); return err("failed"); } });
  await arrived;
  await delay(50);
  assert.equal(f.open(), false, "new submissions are refused while the last one settles");
  assert.equal(existsSync(batchPaths(f.root, sha).journal), false, "nothing is reserved before that");
  inFlight.value();
  assert.deepEqual(await first, { check: "demo-batch", status: "failed", sha, phase: "funded", code: "BATCH_ORIGINALS_FAILED", manifest: f.report });
  await f.reopened();

  const stopped = await runBatch({ ...f.deps, async run() { process.emit("SIGTERM"); return err("stopped"); } });
  assert(stopped.status === "failed" && stopped.code === "BATCH_INTERRUPTED");
  await f.reopened();

  const resumed = await runBatch({ ...f.deps, async manifest() { await f.reopened(); return f.report; } });
  assert.equal(resumed.status, "complete", "the manifest is written with submissions open again");
  assert.deepEqual(f.writes, ["top-up", "originals", "originals", "curated"]);
  assert.equal(f.holds(), 3);
  assert.equal((await runBatch(f.deps)).status, "complete");
  assert.equal(f.holds(), 3, "a completed batch does not pause anyone");
});

test("a staging batch that cannot pause submissions, or loses the pause, writes nothing more", async t => {
  const f = await staging(t);
  const refused = { check: "demo-batch", status: "failed", sha, phase: "unreserved", manifest: { status: "unavailable", code: "BATCH_NOT_RESERVED" } };
  const older = http.createServer((_, response) => { response.writeHead(405).end("Expected an RPC POST"); });
  older.listen(0, "127.0.0.1");
  await once(older, "listening");
  t.after(() => { older.close(); });
  const address = older.address(), rpc = process.env.RPC_URL;
  assert(address && typeof address !== "string");
  process.env.RPC_URL = "http://127.0.0.1:" + address.port;
  assert.deepEqual(await runBatch(f.deps), { ...refused, code: "BATCH_WALLET_GATE_UNAVAILABLE" });

  process.env.RPC_URL = rpc;
  const inFlight = f.queue.walletGate.admit();
  assert(inFlight.kind === "some");
  const arrived = once(f.queue.server, "request");
  const waiting = runBatch(f.deps);
  await arrived;
  process.emit("SIGTERM");
  assert.deepEqual(await waiting, { ...refused, code: "BATCH_INTERRUPTED" });
  await f.reopened();
  inFlight.value();
  assert.deepEqual(f.writes, []);
  assert.equal(existsSync(batchPaths(f.root, sha).dir), false);

  const lost = await runBatch({ ...f.deps, async run(_file, _args, control) {
    f.queue.walletGate.disconnect();
    await once(control.signal, "abort", { signal: AbortSignal.timeout(5000) });
    return err("stopped");
  } });
  assert.deepEqual(lost, { check: "demo-batch", status: "failed", sha, phase: "funded", code: "BATCH_WALLET_GATE_LOST", manifest: f.report });
  assert.deepEqual(f.writes, ["top-up"]);
});

test("a second batch is refused while one runs, and an unproven lock has its own code", async () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-batch-"));
  const saved = { ...process.env };
  Object.assign(process.env, { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" });
  delete process.env.ENV;
  delete process.env.DEMO_WALLET_RPC_ORIGIN;
  try {
    const { lock } = batchPaths(root, sha);
    const deps: BatchDependencies = { provider: fakeChain().provider, root, sha, originals: 96, images: undefined, curatedBundle: "curated.cjs", retryDelayMs: 0,
      now: () => new Date(), async manifest() { return { status: "unavailable", code: "UNEXPECTED_CALL" }; },
      async topUp() { return assert.fail("a refused batch writes nothing"); }, async run() { return assert.fail("a refused batch starts nothing"); } };
    const refused = { check: "demo-batch", status: "failed", sha, phase: "unreserved", manifest: { status: "unavailable", code: "BATCH_NOT_RESERVED" } };
    mkdirSync(join(root, "batches"));
    const active = await holdRunLock(lock);
    assert(active.kind === "ok");
    assert.deepEqual(await runBatch(deps), { ...refused, code: "BATCH_ALREADY_ACTIVE" });
    await active.value.release();
    writeFileSync(lock, "17");
    assert.deepEqual(await runBatch(deps), { ...refused, code: "BATCH_LOCK_UNPROVEN" });
    assert.equal(readFileSync(lock, "utf8"), "17");
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a batch stops when its start block is no longer canonical", async () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-batch-"));
  const saved = { ...process.env };
  Object.assign(process.env, { RPC_URL: "http://127.0.0.1:8545", FRONTEND_URL: "http://127.0.0.1:34177" });
  delete process.env.ENV;
  try {
    const { tag } = release();
    const paths = batchPaths(root, sha);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.journal, JSON.stringify(reserveBatch({ tag, originals: 96 }, { number: 100, hash: hash(999) }, new Date())));
    let writes = 0;
    const outcome = await runBatch({ provider: fakeChain().provider, root, sha, originals: 96, images: undefined, curatedBundle: "curated.cjs", retryDelayMs: 0,
      now: () => new Date(), async topUp() { writes++; return evidence; }, async run() { writes++; return ok(undefined); },
      async manifest() { writes++; return { status: "unavailable", code: "UNEXPECTED_CALL" }; } });
    assert.deepEqual(outcome, { check: "demo-batch", status: "failed", sha, phase: "reserved", code: "BATCH_FORK_CHANGED",
      manifest: { status: "unavailable", code: "BATCH_FORK_CHANGED" } }, "receipts on a changed fork do not describe the batch");
    assert.equal(writes, 0);
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});
