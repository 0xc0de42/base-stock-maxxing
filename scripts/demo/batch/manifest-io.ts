import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { parallel } from "../seed/batches";
import { batchJournalSchema, batchPaths, matchesPlan } from "./journal";
import { buildManifest, parseBatchManifest, summarizeManifest, manifestHashes, type BatchManifest, type ReceiptFacts } from "./manifest";
import { releaseNaming } from "./naming";
import { curatedSources, originalSources, originalSymbol } from "./sources";
import type { BatchListing } from "./compare";
import type { ManifestReport } from "./summary";

/** The receipt fields the manifest records. ethers' JsonRpcProvider satisfies this. */
export interface ReceiptReader {
  getTransactionReceipt(hash: string): Promise<{
    blockNumber: number; status: number | null; from: string; gasUsed: bigint; fee: bigint;
  } | null>;
}

export type ManifestError =
  | "BATCH_JOURNAL_MISMATCH" | "BATCH_NOT_RESERVED" | "BATCH_JOURNAL_INVALID" | "BATCH_EVIDENCE_UNREADABLE" | "BATCH_EVIDENCE_INVALID"
  | "INVALID_BATCH_SERIAL" | "INVALID_RELEASE_SHA" | "BATCH_RECEIPTS_UNAVAILABLE" | "BATCH_MANIFEST_WRITE_FAILED";

export const manifestFile = (root: string, sha: string) => join(batchPaths(root, sha).dir, "manifest.json");

/** Missing file is `none`; an unreadable or non-JSON file is an error, never an empty value. */
function readJson(file: string): Result<Option<unknown>, "BATCH_EVIDENCE_UNREADABLE"> {
  if (!existsSync(file)) return ok(none());
  try { return ok(some(JSON.parse(readFileSync(file, "utf8")))); }
  catch { return err("BATCH_EVIDENCE_UNREADABLE"); }
}

async function receipts(reader: ReceiptReader, hashes: readonly string[], width: number):
  Promise<Result<Map<string, Option<ReceiptFacts>>, "BATCH_RECEIPTS_UNAVAILABLE">> {
  const facts = new Map<string, Option<ReceiptFacts>>();
  try {
    await parallel(hashes, width, async hash => {
      const receipt = await reader.getTransactionReceipt(hash);
      facts.set(hash, receipt === null || receipt.status === null ? none() : some({
        block: receipt.blockNumber, status: receipt.status === 1 ? "success" : "reverted", from: receipt.from,
        gasUsed: String(receipt.gasUsed), feeWei: String(receipt.fee),
      }));
    });
  } catch {
    // RPC failures are not "no receipt": the manifest is not written from incomplete reads.
    return err("BATCH_RECEIPTS_UNAVAILABLE");
  }
  return ok(facts);
}

/** Build the manifest for `/demo/batches/<sha>/` from its journal, launch records and receipts. */
export async function collectManifest(reader: ReceiptReader, root: string, sha: string, stop: Option<string>, now: Date,
  width = 4): Promise<Result<BatchManifest, ManifestError>> {
  const paths = batchPaths(root, sha);
  const saved = readJson(paths.journal);
  if (saved.kind === "error") return saved;
  if (saved.value.kind === "none") return err("BATCH_NOT_RESERVED");
  const journal = batchJournalSchema.safeParse(saved.value.value);
  if (!journal.success || journal.data.sha !== sha) return err("BATCH_JOURNAL_INVALID");
  const naming = releaseNaming(sha, journal.data.originals);
  if (naming.kind === "error") return err(naming.error === "BATCH_SYMBOL_COLLISION" ? "BATCH_JOURNAL_INVALID" : naming.error);
  if (naming.value.kind !== "release") return err("INVALID_RELEASE_SHA");
  const release = naming.value;
  if (!matchesPlan(journal.data, release)) return err("BATCH_JOURNAL_MISMATCH");
  const records = new Map<string, unknown>();
  for (let i = 0; i < release.originals; i++) {
    const symbol = originalSymbol(release, i);
    if (symbol.kind === "error") return symbol;
    const record = readJson(join(paths.population, symbol.value + ".json"));
    if (record.kind === "error") return record;
    if (record.value.kind === "some") records.set(symbol.value, record.value.value);
  }
  const run = readJson(join(paths.curatedRun, "run.json"));
  const report = readJson(join(paths.curatedRun, "report.json"));
  if (run.kind === "error") return run;
  if (report.kind === "error") return report;
  const originals = originalSources(release, records);
  if (originals.kind === "error") return originals;
  const curated = curatedSources(release, run.value, report.value);
  if (curated.kind === "error") return curated;
  const facts = await receipts(reader, manifestHashes(originals.value, curated.value), width);
  if (facts.kind === "error") return facts;
  return ok(buildManifest({ journal: journal.data, stop, writtenAt: now, originals: originals.value,
    curated: curated.value, receipts: facts.value }));
}

export function writeManifest(root: string, manifest: BatchManifest): Result<void, "BATCH_MANIFEST_WRITE_FAILED"> {
  const file = manifestFile(root, manifest.sha);
  try {
    writeFileSync(file + ".tmp", JSON.stringify(manifest, null, 2) + "\n", { flush: true, mode: 0o600 });
    renameSync(file + ".tmp", file);
    return ok(undefined);
  } catch {
    return err("BATCH_MANIFEST_WRITE_FAILED");
  }
}

/** Driver adapter: write the manifest and report its summary for the outcome line. */
export async function recordManifest(reader: ReceiptReader, root: string, sha: string, stop: Option<string>, now: Date):
  Promise<ManifestReport> {
  const manifest = await collectManifest(reader, root, sha, stop, now);
  if (manifest.kind === "error") return { status: "unavailable", code: manifest.error };
  const written = writeManifest(root, manifest.value);
  if (written.kind === "error") return { status: "unavailable", code: written.error };
  return { status: "written", summary: summarizeManifest(manifest.value) };
}

/** Every batch directory under `<root>/batches`, oldest start first; `active.lock` is not a batch. */
export function listBatches(root: string): BatchListing[] {
  const dir = join(root, "batches");
  if (!existsSync(dir)) return [];
  const listings = readdirSync(dir).filter(name => /^[0-9a-f]{40}$/.test(name)).map(sha => {
    const journal = readJson(batchPaths(root, sha).journal);
    const parsed = journal.kind === "ok" && journal.value.kind === "some" ? batchJournalSchema.safeParse(journal.value.value) : undefined;
    const phase: Option<string> = parsed?.success ? some(parsed.data.phase) : none();
    const startedAt = parsed?.success ? parsed.data.startedAt : "";
    const file = readJson(manifestFile(root, sha));
    let manifest: BatchListing["manifest"];
    if (file.kind === "error") manifest = err(file.error);
    else if (file.value.kind === "none") manifest = err("BATCH_MANIFEST_MISSING");
    else {
      const read = parseBatchManifest(file.value.value);
      manifest = read.kind === "ok" && read.value.sha !== sha ? err("BATCH_MANIFEST_INVALID") : read;
    }
    return { startedAt, listing: { sha, phase, manifest } };
  });
  return listings.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.listing.sha.localeCompare(b.listing.sha))
    .map(entry => entry.listing);
}
