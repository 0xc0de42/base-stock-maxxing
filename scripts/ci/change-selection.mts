/** Pure model of which Validate jobs a PR's changed files require. Unknown paths select every job. */

import { GROUPS, affectedGroups, type Group } from "./integration-groups.mjs";

/** Conditional job ids in validate.yml. Tooling also checks repository layout, so it always runs. */
export const JOBS = ["backend", "frontend", "contracts", "tooling", "integration", "image", "infrastructure"] as const;
export type Job = (typeof JOBS)[number];
export type Selection = Readonly<Record<Job, boolean> & { groups: readonly Group[]; proposed: readonly Group[] }>;

interface Rule { matches: (file: string) => boolean; jobs: readonly Job[] }

const under = (...prefixes: readonly string[]) => (file: string) => prefixes.some(prefix => file.startsWith(prefix));
const exactly = (...files: readonly string[]) => (file: string) => files.includes(file);

/**
 * First matching rule wins; order runs from specific to general. The jobs follow imports and build inputs:
 * CI scripts and tests are checked by tooling and do not build the runtime bundles. The frontend unit
 * tests import committed contract ABIs; tsconfig.tools.json type checks all scripts and tests (tooling).
 */
const RULES: readonly Rule[] = [
  { matches: exactly("scripts/ci/change-selection.mts", "scripts/ci/changes.mts", "scripts/ci/integration-groups.mts",
    "scripts/ci/verify-integration.mts", "scripts/ci/integration-evidence.mts"), jobs: ["integration"] },
  { matches: under("docs/", "scripts/ci/", "tests/ci/"), jobs: [] },
  { matches: exactly(".github/workflows/validate.yml", ".github/workflows/build-preview.yml",
    ".github/workflows/close-preview.yml", ".github/workflows/expire-previews.yml"), jobs: [] },
  { matches: exactly(".github/workflows/terraform.yml"), jobs: ["infrastructure"] },
  { matches: exactly("README.md", "AGENTS.md", "THIRD_PARTY_NOTICES.md"), jobs: [] },
  { matches: under("infra/"), jobs: ["infrastructure"] },
  { matches: under("backend/", "packages/indexer/", "scripts/indexer/", "tests/unit/indexing/"), jobs: ["backend", "integration", "image"] },
  { matches: under("scripts/baseline/", "tests/unit/baseline/"), jobs: ["backend", "image"] },
  { matches: under("packages/"), jobs: ["backend", "frontend", "integration", "image"] },
  { matches: under("frontend/"), jobs: ["frontend", "integration", "image"] },
  { matches: under("contracts/", "scripts/contracts/"), jobs: ["contracts", "frontend", "integration", "image"] },
  { matches: under("scripts/demo/"), jobs: ["integration", "image"] },
  { matches: exactly("scripts/frontend.cts"), jobs: ["frontend", "image"] },
  { matches: under("scripts/deploy/"), jobs: ["integration", "image"] },
  { matches: under("scripts/maintenance/"), jobs: ["image"] },
  { matches: under("tests/unit/catalog/"), jobs: ["backend", "image"] },
  { matches: exactly("tests/baselines/catalog.json"), jobs: ["backend", "image"] },
  { matches: under("tests/unit/frontend/", "tests/browser/", "tests/fixtures/frontend/"), jobs: ["frontend"] },
  { matches: exactly("tests/baselines/frontend.json"), jobs: ["frontend"] },
  { matches: under("tests/integration/"), jobs: ["integration"] },
  { matches: under("tests/unit/demo/", "tests/unit/tooling/", "tests/fixtures/tooling/", "tests/fork/",
    "tests/archive/", "tests/types/"), jobs: [] },
  { matches: exactly("tests/baselines/demo.json", "tests/baselines/tooling.json"), jobs: [] },
  { matches: under("deploy/", "docker/"), jobs: ["integration", "image"] },
];

function selection(has: (job: Job) => boolean, proposed: readonly Group[], groups: readonly Group[]): Selection {
  return {
    backend: has("backend"), frontend: has("frontend"), contracts: has("contracts"), tooling: has("tooling"),
    integration: groups.length > 0, proposed, groups, image: has("image"), infrastructure: has("infrastructure"),
  };
}
const every = selection(() => true, GROUPS, GROUPS);

/** Every job, for master, weekly and manual runs, and for a PR whose changes cannot be classified. */
export function fullSelection(): Selection { return every; }

/**
 * Jobs for a PR's complete diff against its base. An empty diff, or any path no rule names (new workflows,
 * root package and TypeScript configuration, shared test helpers, the script runner), selects every job.
 */
export function selectJobs(files: readonly string[], filter: readonly Group[] = []): Selection {
  if (!files.length) return every;
  const selected = new Set<Job>(["tooling"]);
  const affected = new Set<Group>();
  for (const file of files) {
    const rule = RULES.find(candidate => candidate.matches(file));
    if (!rule) return every;
    if (rule.jobs.includes("integration")) for (const group of affectedGroups(file)) affected.add(group);
    for (const job of rule.jobs) selected.add(job);
  }
  const proposed = GROUPS.filter(group => affected.has(group));
  // Observe by default. Groups become eligible to skip one at a time after comparison.
  const groups = selected.has("integration") ? GROUPS.filter(group => affected.has(group) || !filter.includes(group)) : [];
  return selection(job => selected.has(job), proposed, groups);
}
