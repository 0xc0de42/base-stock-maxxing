import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { id, type AbstractProvider, type Signer } from "ethers";
import { entriesBeforeSigning, readEntries, saveEntry, type Entry, type Reader, type ReviewedStep } from "../../../frontend/src/fusion/live/journal.ts";
import { trackedOutcome } from "../../../frontend/src/fusion/live/recovery.ts";
import { testDouble } from "../../helpers/test-double.cts";

const account = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const block = { number: 10, timestamp: 100, hash: id("block") };
const scope = id("scope");
const launch: ReviewedStep = { account, block, expiresAt: 200, review: id("launch"), step: "create",
  launch: { share: vault, vault }, call: { to: vault, data: "0x01", value: 0n } };
const deposit: ReviewedStep = { account, block, expiresAt: 200, review: id("deposit"), step: "deposit",
  call: { to: vault, data: "0x02", value: 0n },
  terms: { kind: "deposit", target: vault, maxUsdc: 100n, weights: [4000, 6000, 0, 0, 0], gross: 90n,
    shares: 1n, childTotal: 0n, assetsHash: id("assets"), feesHash: id("fees"), quoteBlock: block } };
const saved = ({ call, ...step }: ReviewedStep): Entry => ({ ...step, id: id(step.step), scope, started: 1, target: call.to,
  value: call.value, dataHash: id(call.data), hashes: [], status: "unknown", active: id("active " + step.step) });
const unavailable = { code: "RECORD_UNAVAILABLE", message: "Transaction journal unavailable. Try again before signing." };

function install(t: TestContext, name: "indexedDB" | "window", value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
}

/** Shared by the tests, because the journal opens its database once and keeps it. */
const state: { opening?: Error; reading?: Error; rows: unknown[] } = { rows: [] };

/** The part of IndexedDB that a read uses. It fails to open, fails to read, or returns `rows`. */
function browserStorage(t: TestContext) {
  Object.assign(state, { opening: undefined, reading: undefined, rows: [] });
  const request = (result: unknown, error?: Error) => {
    const pending = { result, error, onsuccess: () => {}, onerror: () => {} };
    queueMicrotask(() => error ? pending.onerror() : pending.onsuccess());
    return pending;
  };
  const index = { getAll: () => request(state.rows, state.reading) };
  const database = { transaction: () => ({ objectStore: () => ({ index: () => index }) }) };
  install(t, "indexedDB", { open: () => request(database, state.opening) });
  return state;
}

function wallet(executionVersion: 2 | 6) {
  const provider = testDouble<AbstractProvider>({ getNetwork: async () => ({ chainId: 31337n }), getBlock: async () => block,
    getTransactionCount: async () => 0 });
  const common = { schemaVersion: 1 as const, chainId: 31337, deploymentBlock: block.number, settlementToken: token,
    contracts: { factory: vault, implementation: vault, executor: vault } } as const;
  const reader: Reader = { provider, manifest: executionVersion === 6
    ? { ...common, issuanceModel: "clanker-vault", executionVersion, routePolicyVersion: 1, preview: vault, routeConfigHash: id("routes") }
    : { ...common, issuanceModel: "deposit", executionVersion } };
  const signer = testDouble<Signer>({ provider, getAddress: async () => account,
    sendTransaction: () => assert.fail("A step reached the wallet without a readable journal") });
  return { provider, sign: (step: ReviewedStep) => trackedOutcome({ reader, intent: step, signer, progress: () => {} }) };
}

test("a journal that can't be opened or read is refused before signing, and only the history to show goes on without it", async t => {
  const storage = browserStorage(t);
  const { provider } = wallet(2);
  const opening = new Error("Access denied"), reading = new Error("Disk error");
  storage.opening = opening;
  assert.deepEqual(await saveEntry(provider, saved(launch), "claim"), { kind: "error", error: { code: "UNAVAILABLE", cause: opening } });
  const approval: ReviewedStep = { ...deposit, step: "approval", terms: undefined };
  assert.deepEqual(await wallet(2).sign(approval), { kind: "error", error: unavailable }, "Its claim is refused");
  for (const cause of [opening, reading]) {
    if (cause === reading) Object.assign(storage, { opening: undefined, reading });
    for (const next of ["create", "strategy"] as const)
      assert.deepEqual(await entriesBeforeSigning(provider, scope, next), { kind: "error", error: { ...unavailable, cause } });
    assert.deepEqual(await readEntries(provider, scope), []);
    assert.deepEqual(await wallet(2).sign(launch), { kind: "error", error: unavailable });
    assert.deepEqual(await wallet(6).sign(deposit), { kind: "error", error: unavailable });
  }
});

test("a damaged launch stops the next launch, and any damaged or unreviewed row stops a strategy step", async t => {
  const storage = browserStorage(t);
  const { provider } = wallet(2);
  const invalid = { kind: "error", error: { ...unavailable, cause: new Error("Invalid transaction record.") } };
  const ready = (...rows: Entry[]) => ({ kind: "ok", value: rows });
  const approval = saved({ ...deposit, step: "approval" }), created = saved(launch);

  storage.rows = [approval, { step: "approval" }, "damaged"];
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "create"), ready(approval));
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "strategy"), invalid);
  assert.deepEqual(await readEntries(provider, scope), [approval]);

  storage.rows = [approval];
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "indexed"), invalid, "A V6 allocation cannot belong to a V5 vault");
  storage.rows = [created];
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "indexed"), ready(created), "V5 can recover an older launch");
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "create"), ready(created));
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "strategy"), invalid, "The launch has no strategy review");

  storage.rows = [{ ...created, hashes: ["damaged"] }];
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "create"), invalid);
  assert.deepEqual(await wallet(2).sign(launch), { kind: "error", error: unavailable });
  assert.deepEqual(await wallet(6).sign(deposit), { kind: "error", error: unavailable });
  assert.deepEqual(await readEntries(provider, scope), []);
});

test("a browser without IndexedDB can't sign a strategy step", async t => {
  install(t, "window", {});
  const { provider, sign } = wallet(6);
  assert.deepEqual(await sign(deposit), { kind: "error", error: unavailable });
  assert.deepEqual(await entriesBeforeSigning(provider, scope, "create"), { kind: "ok", value: [] });
});
