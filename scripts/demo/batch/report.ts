import { err, ok, type Result } from "@fusion/catalog-contracts";
import { compareManifests, formatComparison, formatListing, type BatchListing } from "./compare";
import { listBatches } from "./manifest-io";
import type { BatchManifest } from "./manifest";

/**
 * `demo:preset -- batches [<sha> <sha>]`: read-only. Lists the release batches on this fork, or
 * compares two of them (full SHAs or unique prefixes of at least seven hex digits).
 */
const root = "/demo";

function select(listings: readonly BatchListing[], prefix: string): Result<BatchManifest, string> {
  if (!/^[0-9a-f]{7,40}$/.test(prefix)) return err("Expected a commit SHA or a prefix of at least seven lowercase hex digits: " + prefix);
  const matches = listings.filter(entry => entry.sha.startsWith(prefix));
  if (matches.length !== 1) return err((matches.length ? "Ambiguous batch " : "No batch ") + prefix);
  const { manifest, sha } = matches[0];
  return manifest.kind === "ok" ? ok(manifest.value) : err(sha + ": " + manifest.error);
}

function main(args: string[]): number {
  const listings = listBatches(root);
  if (args.length === 0) {
    console.log(formatListing(listings));
    return 0;
  }
  if (args.length !== 2) {
    console.error("Use demo:preset -- batches, or demo:preset -- batches <sha> <sha>.");
    return 1;
  }
  const [before, after] = args.map(prefix => select(listings, prefix));
  for (const chosen of [before, after]) if (chosen.kind === "error") { console.error(chosen.error); return 1; }
  if (before.kind === "error" || after.kind === "error") return 1;
  console.log(formatComparison(compareManifests(before.value, after.value)));
  return 0;
}

process.exitCode = main(process.argv.slice(2));
