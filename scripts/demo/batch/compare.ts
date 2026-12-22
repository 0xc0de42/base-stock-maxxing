import { formatUnits } from "ethers";
import type { Option, Result } from "@fusion/catalog-contracts";
import type { BatchManifest } from "./manifest";
import { summarizeManifest } from "./manifest";
import { LAUNCH_STATUSES, type BatchSummary, type KnownTotal, type LaunchStatus } from "./summary";

/** One `/demo/batches/<sha>/` directory as the comparison command found it. */
export interface BatchListing {
  sha: string;
  /** Phase from batch.json, when the journal is readable. */
  phase: Option<string>;
  manifest: Result<BatchManifest, string>;
}

export interface StatusChange { serial: number; before: Option<LaunchStatus>; after: Option<LaunchStatus> }
export interface BatchComparison {
  before: { sha: string; summary: BatchSummary };
  after: { sha: string; summary: BatchSummary };
  /** Launches by serial whose check result differs (serials are comparable across batches: same slot, same recipe). */
  changes: StatusChange[];
}

/** Pure: compare two manifests slot by slot. */
export function compareManifests(before: BatchManifest, after: BatchManifest): BatchComparison {
  const statuses = (manifest: BatchManifest) => new Map(manifest.tokens.map(token => [token.serial, token.status]));
  const a = statuses(before), b = statuses(after);
  const serials = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y);
  const option = (value: LaunchStatus | undefined): Option<LaunchStatus> =>
    value === undefined ? { kind: "none" } : { kind: "some", value };
  return {
    before: { sha: before.sha, summary: summarizeManifest(before) },
    after: { sha: after.sha, summary: summarizeManifest(after) },
    changes: serials.filter(serial => a.get(serial) !== b.get(serial))
      .map(serial => ({ serial, before: option(a.get(serial)), after: option(b.get(serial)) })),
  };
}

const known = (total: KnownTotal, show: (value: bigint) => string) =>
  show(BigInt(total.value)) + (total.missing ? ` (+${total.missing} unknown)` : "");
const eth = (value: bigint) => formatUnits(value, 18) + " ETH";
const usdc = (value: bigint) => formatUnits(value, 6) + " USDC";
const plain = (value: bigint) => value.toString();
const signed = (value: bigint, show: (value: bigint) => string) => (value > 0n ? "+" : value < 0n ? "-" : "") +
  show(value < 0n ? -value : value);
const range = (summary: BatchSummary) =>
  summary.blocks.first + ".." + (summary.blocks.last.kind === "some" ? summary.blocks.last.value : "?");
const failed = (summary: BatchSummary) => summary.launches - summary.byStatus.verified;
const statusText = (value: Option<LaunchStatus>) => value.kind === "some" ? value.value : "absent";

function table(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
  return rows.map(row => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}

/** Pure: one line per batch directory, newest start first when known. */
export function formatListing(listings: readonly BatchListing[]): string {
  if (listings.length === 0) return "No demo batches under /demo/batches.";
  const rows = [["sha", "manifest", "started", "blocks", "launches", "verified", "not verified", "gas", "fees", "spent"]];
  for (const entry of listings) {
    const manifest = entry.manifest;
    if (manifest.kind === "error") {
      rows.push([entry.sha.slice(0, 12), manifest.error, "-", "-", "-", "-", "-", "-", "-",
        entry.phase.kind === "some" ? "journal " + entry.phase.value : "no journal"]);
      continue;
    }
    const summary = summarizeManifest(manifest.value);
    rows.push([entry.sha.slice(0, 12), summary.status, manifest.value.startedAt, range(summary), String(summary.launches),
      String(summary.byStatus.verified), String(failed(summary)), known(summary.gasUsed, plain), known(summary.feeWei, eth),
      known(summary.spentUsdc, usdc)]);
  }
  return table(rows);
}

/** Pure: two batches side by side, then their per-launch differences. */
export function formatComparison(comparison: BatchComparison): string {
  const { before, after } = comparison;
  const a = before.summary, b = after.summary;
  const delta = (x: KnownTotal, y: KnownTotal, show: (value: bigint) => string) =>
    x.missing || y.missing ? "n/a (unknown values)" : signed(BigInt(y.value) - BigInt(x.value), show);
  const count = (x: number, y: number) => signed(BigInt(y - x), plain);
  const rows = [
    ["", before.sha.slice(0, 12), after.sha.slice(0, 12), "difference"],
    ["manifest", a.status, b.status, a.status === b.status ? "" : "changed"],
    ["blocks", range(a), range(b), ""],
    ["launches", String(a.launches), String(b.launches), count(a.launches, b.launches)],
    ...LAUNCH_STATUSES.map(status => [status, String(a.byStatus[status]), String(b.byStatus[status]),
      count(a.byStatus[status], b.byStatus[status])]),
    ["gas used", known(a.gasUsed, plain), known(b.gasUsed, plain), delta(a.gasUsed, b.gasUsed, plain)],
    ["fees", known(a.feeWei, eth), known(b.feeWei, eth), delta(a.feeWei, b.feeWei, eth)],
    ["spent", known(a.spentUsdc, usdc), known(b.spentUsdc, usdc), delta(a.spentUsdc, b.spentUsdc, usdc)],
  ];
  const changes = comparison.changes.length === 0 ? "No per-launch check differences."
    : "Per-launch check differences (serial: before -> after):\n" + comparison.changes
      .map(change => `  ${change.serial}: ${statusText(change.before)} -> ${statusText(change.after)}`).join("\n");
  return table(rows) + "\n\n" + changes;
}
