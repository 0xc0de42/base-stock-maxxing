import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

export const GROUPS = ["chain", "database", "reader", "wallet", "runtime"] as const;
export type Group = typeof GROUPS[number];
export const GROUP_STEPS = {
  chain: ["suites"],
  database: ["indexer-database", "indexer-recovery", "indexer-replay"],
  reader: ["indexer-reader", "indexer-launches"],
  wallet: ["indexer-wallet", "indexer-registration"],
  runtime: ["split-runtime", "fork-startup", "release-recovery"],
} as const satisfies Record<Group, readonly string[]>;

const groupList = z.array(z.enum(GROUPS)).refine(values => new Set(values).size === values.length);

export function parseGroups(value: string): Result<readonly Group[], { code: "INVALID_INTEGRATION_GROUPS" }> {
  let raw: unknown;
  try { raw = JSON.parse(value); }
  catch { return err({ code: "INVALID_INTEGRATION_GROUPS" }); }
  const parsed = groupList.safeParse(raw);
  return parsed.success ? ok(parsed.data) : err({ code: "INVALID_INTEGRATION_GROUPS" });
}

/** Only audited paths may narrow integration. Shared inputs and new test files keep the full suite. */
export function affectedGroups(file: string): readonly Group[] {
  if (file === "frontend/app/globals.css") return [];
  if (file.startsWith("frontend/")) {
    // The journal bundles client code. Split tests exercise the frontend/server boundary.
    return /wallet|rpc|transaction|execution|approval|fork/i.test(file)
      ? ["chain", "wallet", "runtime"] : ["chain", "runtime"];
  }
  if (file.startsWith("scripts/deploy/")) return ["runtime", "wallet"];
  if (file.startsWith("backend/src/assets/")) return ["database", "reader", "runtime"];
  if (file.startsWith("tests/integration/")) {
    const test = file.slice("tests/integration/".length);
    if (test === "index-journal.integration.cts") return ["chain"];
    if (/^(split-.+|fork-startup|lightsail-release|staging-anvil|staging-populate)\.test\.mts$/.test(test)) return ["runtime"];
    if (/^indexer-(wallet|operations|provision|registration)\.test\.mts$/.test(test)) return ["wallet"];
    if (/^(indexer-(reader|quotes|launches)|indexed-assets)\.test\.mts$/.test(test)) return ["reader"];
    if (/^indexer(-(?:application|balances|baskets|consumer|history|replay|reviews|routes|valuation-import))?\.test\.mts$/.test(test))
      return ["database"];
  }
  return GROUPS;
}
