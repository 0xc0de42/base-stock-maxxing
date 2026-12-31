/** Pure model of which Validate jobs a PR's changed files require. Unknown paths select every job. */

import { GROUPS, affectedGroups, type Group } from "./integration-groups.mjs";

/** Conditional job ids in validate.yml. Docs-only PRs check source layout in the selection job. */
export const JOBS = ["backend", "frontend", "contracts", "tooling", "integration", "image", "infrastructure"] as const;
export type Job = (typeof JOBS)[number];
export type Selection = Readonly<Record<Job, boolean> & { indexerImages: boolean; groups: readonly Group[]; proposed: readonly Group[] }>;

interface Rule { matches: (file: string) => boolean; jobs: readonly Job[] }

const under = (...prefixes: readonly string[]) => (file: string) => prefixes.some(prefix => file.startsWith(prefix));
const exactly = (...files: readonly string[]) => (file: string) => files.includes(file);

export function documentationOnly(files: readonly string[]): boolean {
  return files.length > 0 && files.every(file => (file.startsWith("docs/") && file.endsWith(".md"))
    || file === "README.md" || file === "AGENTS.md" || file === "THIRD_PARTY_NOTICES.md");
}

// docker/indexer.Dockerfile has a smaller input set than the combined release image.
// Unclassified changes bypass this optimization via fullSelection().
function indexerInput(file: string): boolean {
  return file.startsWith("packages/") || file.startsWith("docker/") || file.startsWith("deploy/")
    || file === "backend/src/catalog/cstockListing.json" || file === "backend/src/catalog/cstockPools.json"
    || file === "backend/src/catalog/clankerTrending.ts"
    || file === "tests/unit/catalog/fixtures/clanker-logs.json";
}

const RULES: readonly Rule[] = [
  { matches: exactly("scripts/ci/change-selection.mts", "scripts/ci/changes.mts", "scripts/ci/integration-groups.mts",
    "scripts/ci/verify-integration.mts", "scripts/ci/integration-evidence.mts"), jobs: ["integration"] },
  { matches: exactly("scripts/ci/preview-build.mts", "scripts/ci/preview-browser.mts"), jobs: ["frontend"] },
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

function selection(has: (job: Job) => boolean, proposed: readonly Group[], groups: readonly Group[], indexerImages: boolean): Selection {
  return {
    backend: has("backend"), frontend: has("frontend"), contracts: has("contracts"), tooling: has("tooling"),
    integration: groups.length > 0, proposed, groups, indexerImages, image: has("image"), infrastructure: has("infrastructure"),
  };
}
const every = selection(() => true, GROUPS, GROUPS, true);

/** Every job, for master, weekly and manual runs, and for a PR whose changes cannot be classified. */
export function fullSelection(): Selection { return every; }

/**
 * Jobs for a PR's complete diff against its base. An empty diff, or any path no rule names (new workflows,
 * root package and TypeScript configuration, shared test helpers, the script runner), selects every job.
 */
export function selectJobs(files: readonly string[], filter: readonly Group[] = []): Selection {
  if (!files.length) return every;
  const selected = new Set<Job>(documentationOnly(files) ? [] : ["tooling"]);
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
  return selection(job => selected.has(job), proposed, groups, selected.has("image") && files.some(indexerInput));
}

/** Preview deployment is independent of wider CI validation. */
export function previewInput(path: string): boolean {
  if (/(^|\/)(__tests__|__mocks__|__snapshots__|tests?|test-results|docs?|e2e|specs?|fixtures|server)(\/|$)/i.test(path)
    || /\.(mdx?|rst|txt|snap)$|\.(test|spec)\.[^/]+$/i.test(path)
    || /^frontend\/(app\/api\/|pages\/api\/|lib\/fusion\/|scripts\/|instrumentation\.ts$)/.test(path)) return false;
  return path.startsWith("frontend/") || /^packages\/(catalog-contracts|catalog-domain|fusion-read|http)\//.test(path)
    || ["scripts/frontend.cts", "package.json", "package-lock.json"].includes(path);
}
