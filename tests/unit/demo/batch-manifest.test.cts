import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { none, some } from "@fusion/catalog-contracts";
import { releaseNaming, type Naming } from "../../../scripts/demo/batch/naming";
import {
  batchPaths, recordComplete, recordOriginals, recordTopUp, reserveBatch, type BatchJournal, type TopUpEvidence,
} from "../../../scripts/demo/batch/journal";
import { buildManifest, parseBatchManifest, summarizeManifest, type BatchManifest, type ReceiptFacts } from "../../../scripts/demo/batch/manifest";
import { curatedSources, originalSources, originalSymbol } from "../../../scripts/demo/batch/sources";
import { collectManifest, listBatches, manifestFile, recordManifest, type ReceiptReader } from "../../../scripts/demo/batch/manifest-io";
import { compareManifests, formatComparison, formatListing } from "../../../scripts/demo/batch/compare";
import { activity, identity } from "../../../scripts/demo/curated/collection";
import { recipes } from "../../../scripts/demo/curated/recipes";

const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const later = "c0ffee00e5f60718293a4b5c6d7e8f9012345678";
const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const creator = address(0xc2), trader = address(0xc3);
const evidence: TopUpEvidence = { block: { number: 101, hash: hash(101) }, receipts: [], wallets: [] };

function release(value = sha): Extract<Naming, { kind: "release" }> {
  const naming = releaseNaming(value, 96);
  assert(naming.kind === "ok" && naming.value.kind === "release");
  return naming.value;
}
function journals(value = sha) {
  const { tag } = release(value);
  const reserved = reserveBatch({ tag, originals: 96 }, { number: 100, hash: hash(100) }, new Date("2026-12-22T10:00:00.000Z"));
  const originals = recordOriginals(recordTopUp(reserved, evidence), { number: 400, hash: hash(400) });
  const complete = recordComplete(originals, { number: 900, hash: hash(900) }, new Date("2026-12-22T10:40:00.000Z"));
  return { reserved, originals, complete };
}
const symbol = (i: number, naming = release()) => {
  const result = originalSymbol(naming, i);
  assert(result.kind === "ok");
  return result.value;
};
/** A verified original record as the seed runner writes it, with constituents from the slot's plan. */
function verifiedRecord(i: number, naming = release()) {
  // The showcase parent (slot 2) holds this batch's first two vaults.
  const planned = originalSources(naming, new Map([0, 1].map(n => [symbol(n, naming), { vault: address(0x1000 + n) }])));
  assert(planned.kind === "ok");
  const targets = planned.value[i].targets;
  assert(targets.kind === "some");
  return { symbol: symbol(i, naming), vault: address(0x1000 + i), name: planned.value[i].name, phase: "launch",
    creation: hash(10_000 + i), deposit: hash(20_000 + i), creatorSpent: "5000000", traderSpent: "2000000", traderShares: "1",
    complete: true, review: { legs: [...targets.value.keys()].map(asset => ({ asset, amount: "1", ratio: {} })) } };
}
const receipt = (from: string, gas: number, status: ReceiptFacts["status"] = "success"): ReceiptFacts =>
  ({ block: 200, status, from, gasUsed: String(gas), feeWei: String(gas * 10) });

test("a partial manifest marks unlaunched slots missing and leaves unknown values absent", () => {
  const naming = release();
  const { originals: journal } = journals();
  const records = new Map<string, unknown>([
    [symbol(5), verifiedRecord(5)],
    // Creation sent, receipt not journaled yet.
    [symbol(6), { symbol: symbol(6), vault: address(0x2006), creationHash: hash(30_006), creatorSpent: "5000000" }],
    [symbol(7), { symbol: "WRONG", vault: address(0x2007) }],
  ]);
  const originals = originalSources(naming, records);
  const curated = curatedSources(naming, none(), none());
  assert(originals.kind === "ok" && curated.kind === "ok");
  // The verified record's purchase receipt is missing: gas is unknown, not zero.
  const receipts = new Map([[hash(10_005), some(receipt(creator, 100_000))], [hash(20_005), none<ReceiptFacts>()]]);
  const manifest = buildManifest({ journal, stop: some("BATCH_CURATED_FAILED"), writtenAt: new Date("2026-12-22T10:30:00.000Z"),
    originals: originals.value, curated: curated.value, receipts });
  assert(manifest.status === "partial");
  assert.equal(manifest.phase, "originals");
  assert.deepEqual(manifest.stop, some("BATCH_CURATED_FAILED"));
  assert.deepEqual(manifest.end, some({ number: 400, hash: hash(400) }));
  assert.equal(manifest.tokens.length, 113);

  const verified = manifest.tokens[5];
  assert.equal(verified.symbol, "DA1B206");
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.creator, some(creator), "the creator comes from the creation receipt");
  assert.deepEqual(verified.gasUsed, none());
  assert.deepEqual(verified.spentUsdc, some("7000000"));
  assert(verified.constituents.kind === "some" && verified.constituents.value.every(c => c.targetBps.kind === "some"));
  assert.equal(manifest.tokens[6].status, "pending");
  assert.deepEqual(manifest.tokens[6].spentUsdc, none(), "a quoted debit is not a verified spend");
  assert.deepEqual(manifest.tokens[7].reason, some("RECORD_INVALID"));
  assert.equal(manifest.tokens[0].status, "missing");
  assert.deepEqual(manifest.tokens[0].vault, none());
  assert.equal(manifest.tokens[96].origin, "curated");
  assert.equal(manifest.tokens[96].serial, 97);

  const summary = summarizeManifest(manifest);
  assert.equal(summary.status, "partial");
  assert.deepEqual(summary.byStatus, { verified: 1, failed: 0, pending: 1, blocked: 0, planned: 0, unverified: 0, invalid: 1, missing: 110 });
  assert.deepEqual(summary.gasUsed, { value: "0", missing: 113 });
  assert.deepEqual(summary.spentUsdc, { value: "7000000", missing: 112 });
  assert.deepEqual(summary.blocks, { first: 101, last: some(400) });
});

test("manifests are versioned and absence must be explicit", () => {
  const { reserved } = journals();
  const originals = originalSources(release(), new Map());
  const curated = curatedSources(release(), none(), none());
  assert(originals.kind === "ok" && curated.kind === "ok");
  const manifest = buildManifest({ journal: reserved, stop: none(), writtenAt: new Date(), originals: originals.value,
    curated: curated.value, receipts: new Map() });
  const wire: unknown = JSON.parse(JSON.stringify(manifest));
  assert.deepEqual(parseBatchManifest(wire), { kind: "ok", value: manifest });
  assert(manifest.status === "partial");
  assert.deepEqual(manifest.end, none(), "a reserved batch has no journaled end");
  assert.deepEqual(parseBatchManifest({ ...manifest, version: 2 }), { kind: "error", error: "BATCH_MANIFEST_VERSION" });
  assert.deepEqual(parseBatchManifest({ ...manifest, end: null }), { kind: "error", error: "BATCH_MANIFEST_INVALID" });
  assert.deepEqual(parseBatchManifest({ ...manifest, status: "complete" }), { kind: "error", error: "BATCH_MANIFEST_INVALID" });
  const token = { ...manifest.tokens[0], gasUsed: some("-5") };
  assert.deepEqual(parseBatchManifest({ ...manifest, tokens: [token] }), { kind: "error", error: "BATCH_MANIFEST_INVALID" });
  assert.deepEqual(parseBatchManifest("{}"), { kind: "error", error: "BATCH_MANIFEST_INVALID" });
});

/** A finished batch on disk: every original verified, curated from the runner's run.json and report.json. */
function writeBatch(root: string, value: string, journal: BatchJournal, options: { failCurated?: boolean } = {}) {
  const naming = release(value);
  const paths = batchPaths(root, value);
  mkdirSync(paths.population, { recursive: true });
  mkdirSync(paths.curatedRun, { recursive: true });
  writeFileSync(paths.journal, JSON.stringify(journal));
  for (let i = 0; i < 96; i++) writeFileSync(join(paths.population, symbol(i, naming) + ".json"), JSON.stringify(verifiedRecord(i, naming)));
  const operations: Record<string, unknown> = {};
  const report = [];
  for (const row of [...recipes].sort((a, b) => a.id - b.id)) {
    const schedule = activity(row.id);
    const steps = ["create", ...schedule.purchases.map(p => p.key), ...(schedule.exit ? ["half", "exit"] : [])];
    for (const [n, step] of steps.entries()) {
      operations[row.key + "-" + step] = { state: "confirmed", kind: n === 0 ? "create" : step === "half" || step === "exit" ? "redeem" : "deposit",
        amount: step === "half" || step === "exit" ? "999" : "1000000", hash: hash(50_000 + row.id * 10 + n) };
    }
    const failed = options.failCurated && row.id === 1;
    report.push({ symbol: identity(row, naming).symbol, name: identity(row, naming).name, creator, address: address(0x5000 + row.id),
      status: failed ? "failed" : "verified", ...(failed && { reason: "EXECUTION_FAILED" }),
      assets: row.picks.map(p => ({ key: p.key, address: address(0x6000), bps: p.bps })) });
  }
  writeFileSync(join(paths.curatedRun, "run.json"), JSON.stringify({ version: 1, operations }));
  writeFileSync(join(paths.curatedRun, "report.json"), JSON.stringify(report));
}

const reader = (gas: number, missing = new Set<string>()): ReceiptReader => ({
  async getTransactionReceipt(value: string) {
    if (missing.has(value)) return null;
    const n = Number(BigInt(value));
    return { blockNumber: 200, status: 1, from: n >= 20_000 && n < 30_000 ? trader : creator, gasUsed: BigInt(gas), fee: BigInt(gas) * 7n };
  },
});

test("a complete batch manifest is built from the journal, launch records and receipts and written privately", async () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-manifest-"));
  try {
    writeBatch(root, sha, journals().complete);
    const report = await recordManifest(reader(50_000), root, sha, none(), new Date("2026-12-22T10:41:00.000Z"));
    assert(report.status === "written");
    assert.equal(report.summary.status, "complete");
    assert.equal(report.summary.byStatus.verified, 113);
    assert.deepEqual(report.summary.blocks, { first: 101, last: some(900) });
    assert.equal(statSync(manifestFile(root, sha)).mode & 0o777, 0o600);
    const saved = parseBatchManifest(JSON.parse(readFileSync(manifestFile(root, sha), "utf8")));
    assert(saved.kind === "ok" && saved.value.status === "complete");
    assert.equal(saved.value.completedAt, "2026-12-22T10:40:00.000Z");
    assert.deepEqual(saved.value.tokens.slice(96).map(token => token.serial),
      [97, 98, 99, 100, 101, 103, 104, 107, 108, 109, 110, 111, 112, 115, 119, 120, 122]);
    const first = saved.value.tokens[96];
    const schedule = activity(1);
    const purchases = schedule.purchases.length;
    assert.deepEqual(first.transactions.map(tx => tx.step), ["create", ...schedule.purchases.map(p => p.key), ...(schedule.exit ? ["half", "exit"] : [])]);
    assert.deepEqual(first.spentUsdc, some(String((1 + purchases) * 1_000_000)), "sales are not spend");
    assert.deepEqual(first.gasUsed, some(String(first.transactions.length * 50_000)));
    assert.deepEqual(first.vault, some(address(0x5001)));
    const parent = saved.value.tokens[2];
    assert(parent.constituents.kind === "some");
    assert.deepEqual(parent.constituents.value.map(c => c.address).sort(), [some(address(0x1000)), some(address(0x1001))].sort(),
      "the showcase parent is built from this batch's own first two vaults");
    // Two receipts per original, one per curated operation.
    const transactions = saved.value.tokens.reduce((n, token) => n + token.transactions.length, 0);
    assert.deepEqual(report.summary.gasUsed, { value: String(transactions * 50_000), missing: 0 });
    assert.deepEqual(report.summary.feeWei, { value: String(transactions * 350_000), missing: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an RPC failure while reading receipts writes no manifest", async () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-manifest-"));
  try {
    writeBatch(root, sha, journals().complete);
    const failing: ReceiptReader = { async getTransactionReceipt() { throw new Error("socket hang up https://key@rpc"); } };
    assert.deepEqual(await recordManifest(failing, root, sha, none(), new Date()), { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" });
    assert.equal(existsSync(manifestFile(root, sha)), false);
    assert.deepEqual(await collectManifest(failing, root, later, none(), new Date()), { kind: "error", error: "BATCH_NOT_RESERVED" });
    writeFileSync(join(batchPaths(root, sha).curatedRun, "report.json"), "{not json");
    assert.deepEqual(await collectManifest(reader(1), root, sha, none(), new Date()), { kind: "error", error: "BATCH_EVIDENCE_UNREADABLE" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("batches are listed and compared slot by slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-manifest-"));
  try {
    writeBatch(root, sha, journals().complete);
    writeBatch(root, later, journals(later).originals, { failCurated: true });
    const missing = new Set([hash(10_003)]);
    assert.equal((await recordManifest(reader(50_000), root, sha, none(), new Date())).status, "written");
    assert.equal((await recordManifest(reader(60_000, missing), root, later, some("BATCH_CURATED_FAILED"), new Date())).status, "written");
    const orphan = "f".repeat(40);
    mkdirSync(batchPaths(root, orphan).dir, { recursive: true });
    writeFileSync(batchPaths(root, orphan).lock, "1");

    const listings = listBatches(root);
    // A directory without a journal sorts first; equal start times sort by SHA.
    assert.deepEqual(listings.map(entry => entry.sha), [orphan, sha, later]);
    const listed = formatListing(listings);
    assert.match(listed, /ffffffffffff\s+BATCH_MANIFEST_MISSING/);
    assert.match(listed, /a1b2c3d4e5f6\s+complete/);
    assert.match(listed, /c0ffee00e5f6\s+partial/);
    assert.doesNotMatch(listed, /active\.lock/);

    const [a, b] = [sha, later].map(value => {
      const entry = listings.find(item => item.sha === value);
      assert(entry && entry.manifest.kind === "ok");
      return entry.manifest.value;
    });
    const comparison = compareManifests(a, b);
    assert.deepEqual(comparison.changes, [{ serial: 97, before: some("verified"), after: some("failed") }]);
    assert.deepEqual(comparison.after.summary.gasUsed.missing, 1, "the launch with a missing receipt has unknown gas");
    const text = formatComparison(comparison);
    assert.match(text, /^launches\s+113\s+113\s+\+?0$/m);
    assert.match(text, /^failed\s+0\s+1\s+\+1$/m);
    assert.match(text, /^gas used .* n\/a \(unknown values\)$/m);
    assert.match(text, /97: verified -> failed/);
    assert.equal(formatComparison(compareManifests(a, a)).includes("No per-launch check differences."), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a manifest from another directory is not accepted for this batch", () => {
  const root = mkdtempSync(join(tmpdir(), "fusion-manifest-"));
  try {
    const { reserved } = journals();
    const originals = originalSources(release(), new Map());
    const curated = curatedSources(release(), none(), none());
    assert(originals.kind === "ok" && curated.kind === "ok");
    const manifest: BatchManifest = buildManifest({ journal: reserved, stop: none(), writtenAt: new Date(), originals: originals.value,
      curated: curated.value, receipts: new Map() });
    mkdirSync(batchPaths(root, later).dir, { recursive: true });
    writeFileSync(manifestFile(root, later), JSON.stringify(manifest));
    const [entry] = listBatches(root);
    assert.deepEqual(entry.manifest, { kind: "error", error: "BATCH_MANIFEST_INVALID" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("a retired batch remains listable and its recorded evidence cannot be regenerated from a changed plan", async t => {
  const root = mkdtempSync(join(tmpdir(), "fusion-legacy-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { complete } = journals();
  const paths = batchPaths(root, sha);
  mkdirSync(paths.dir, { recursive: true });
  const historical = { ...complete, version: 1, curated: 36, fingerprint: undefined };
  writeFileSync(paths.journal, JSON.stringify(historical));
  const file = manifestFile(root, sha);
  writeFileSync(file, "existing evidence");
  assert.deepEqual(listBatches(root)[0].phase, some("complete"));
  const noReads: ReceiptReader = { getTransactionReceipt: async () => assert.fail("unexpected RPC") };
  assert.deepEqual(await recordManifest(noReads, root, sha, none(), new Date()),
    { status: "unavailable", code: "BATCH_JOURNAL_MISMATCH" });
  assert.equal(readFileSync(file, "utf8"), "existing evidence");
});
