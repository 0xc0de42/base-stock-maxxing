import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

const name = z.string().trim().min(1);
const impact = z.enum(["High", "Medium"]);
const baselineSchema = z.object({
  slither: name,
  findings: z.array(z.object({
    check: name, impact, in: name, count: z.number().int().positive(),
    verdict: z.enum(["accepted", "false-positive"]), reason: z.string().trim().min(40),
  })),
});
const parent = z.object({
  name,
  type_specific_fields: z.object({ parent: z.object({ name }).optional() }).optional(),
});
const element = z.object({
  type: name, name,
  type_specific_fields: z.object({ signature: name.optional(), parent: parent.optional() }).optional(),
  source_mapping: z.object({ filename_relative: name, lines: z.array(z.number().int().positive()) }),
});
const reportSchema = z.object({
  success: z.literal(true),
  results: z.object({
    detectors: z.array(z.object({ check: name, impact, elements: z.array(element).min(1) })),
  }),
});

type Comparison = { failures: string[]; notices: string[] };
type AuditError = { code: "INVALID_BASELINE" | "INVALID_REPORT" | "VERSION_MISMATCH" };
type Location = { check: string; in: string; impact: string };
const key = (row: Location) => [row.impact, row.check, row.in].join(" ");

export function compareSlither(
  version: string, baseline: unknown, report: unknown,
): Result<Comparison, AuditError> {
  const reference = baselineSchema.safeParse(baseline);
  if (!reference.success) return err({ code: "INVALID_BASELINE" });
  if (version !== reference.data.slither) return err({ code: "VERSION_MISMATCH" });
  const actual = reportSchema.safeParse(report);
  if (!actual.success) return err({ code: "INVALID_REPORT" });

  const known = new Map<string, number>();
  for (const row of reference.data.findings) {
    if (known.has(key(row))) return err({ code: "INVALID_BASELINE" });
    known.set(key(row), row.count);
  }

  // A location is stable across line moves. Variables have a function parent and contract grandparent.
  const observed = new Map<string, { count: number; source: string }>();
  for (const finding of actual.data.results.detectors) {
    const target = finding.elements.find(e => ["function", "variable", "contract"].includes(e.type))
      ?? finding.elements[0];
    const fields = target.type_specific_fields;
    const owner = fields?.parent;
    const where = [owner?.type_specific_fields?.parent?.name, owner?.name, fields?.signature ?? target.name]
      .filter(Boolean).join(".");
    const id = key({ ...finding, in: where });
    const { filename_relative, lines } = target.source_mapping;
    const item = observed.get(id) ?? { count: 0, source: filename_relative + ":" + (lines[0] ?? "?") };
    item.count++;
    observed.set(id, item);
  }

  const failures: string[] = [];
  const notices: string[] = [];
  for (const [id, item] of observed) {
    const previous = known.get(id) ?? 0;
    if (item.count > previous) failures.push(`${id} at ${item.source} (${previous} -> ${item.count})`);
  }
  // Slither 0.11.6 may omit a known result on a second scan of the same source.
  for (const [id, previous] of known) {
    const count = observed.get(id)?.count ?? 0;
    if (count < previous) notices.push(`${id} (${previous} -> ${count})`);
  }
  return ok({ failures, notices });
}

function runSlither(...args: string[]): string {
  const run = spawnSync("slither", args, {
    cwd: new URL("../../contracts/", import.meta.url), encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error || run.status !== 0) {
    throw new Error(`Slither failed (${run.error?.message ?? run.signal ?? run.status}). Check Foundry and the locked Python environment.`);
  }
  return run.stdout.trim();
}

function main(): number {
  const baseline: unknown = JSON.parse(readFileSync(new URL("../../contracts/audit/slither-baseline.json", import.meta.url), "utf8"));
  const version = runSlither("--version");
  const report: unknown = JSON.parse(runSlither(".", "--config-file", "slither.config.json", "--fail-none", "--json", "-"));
  const result = compareSlither(version, baseline, report);
  if (result.kind === "error") {
    console.error(`Slither ${version}: ${result.error.code}. Check the pinned tool and audit baseline.`);
    return 1;
  }
  for (const notice of result.value.notices) console.log("Fewer observations:", notice);
  if (result.value.failures.length) {
    if (process.env.GITHUB_ACTIONS === "true") {
      console.error(`${result.value.failures.length} locations require private review. Run audit:slither locally.`);
    } else {
      console.error(result.value.failures.join("\n"));
    }
    console.error("Review new or increased findings using docs/architecture/CI-CD.md before updating the baseline.");
    return 1;
  }
  console.log(`Slither ${version} found no new or increased findings.`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Slither audit failed");
    process.exitCode = 1;
  }
}
