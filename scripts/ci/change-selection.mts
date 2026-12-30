/** Pure model of which Validate jobs a PR's changed files require. Unknown paths select every job. */

/** Conditional job ids in validate.yml. Tooling also checks repository layout, so it always runs. */
export const JOBS = ["backend", "frontend", "contracts", "tooling", "integration", "image", "infrastructure", "preview"] as const;
export type Job = (typeof JOBS)[number];
export type Selection = Readonly<Record<Job, boolean>>;

interface Rule { matches: (file: string) => boolean; jobs: readonly Job[] }

const under = (...prefixes: readonly string[]) => (file: string) => prefixes.some(prefix => file.startsWith(prefix));
const exactly = (...files: readonly string[]) => (file: string) => files.includes(file);

/**
 * First matching rule wins; order runs from specific to general. The jobs follow imports and build inputs:
 * docker/Dockerfile copies every source tree except docs and infra into the image; the frontend unit
 * tests import committed contract ABIs; tsconfig.tools.json type checks all scripts and tests (tooling).
 */
const RULES: readonly Rule[] = [
  { matches: under("docs/"), jobs: [] },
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
  { matches: under("scripts/ci/", "scripts/maintenance/"), jobs: ["image"] },
  { matches: under("tests/unit/catalog/"), jobs: ["backend", "image"] },
  { matches: exactly("tests/baselines/catalog.json"), jobs: ["backend", "image"] },
  { matches: under("tests/unit/frontend/", "tests/browser/"), jobs: ["frontend", "image"] },
  { matches: exactly("tests/baselines/frontend.json"), jobs: ["frontend", "image"] },
  { matches: under("tests/fixtures/frontend/"), jobs: ["frontend", "image"] },
  { matches: under("tests/integration/"), jobs: ["integration", "image"] },
  { matches: under("tests/unit/demo/", "tests/unit/tooling/", "tests/fixtures/tooling/", "tests/ci/", "tests/fork/",
    "tests/archive/", "tests/types/"), jobs: ["image"] },
  { matches: exactly("tests/baselines/demo.json", "tests/baselines/tooling.json"), jobs: ["image"] },
  { matches: under("deploy/", "docker/"), jobs: ["integration", "image"] },
];

function selection(has: (job: Job) => boolean): Selection {
  return {
    backend: has("backend"), frontend: has("frontend"), contracts: has("contracts"), tooling: has("tooling"),
    integration: has("integration"), image: has("image"), infrastructure: has("infrastructure"), preview: has("preview"),
  };
}
const every = selection(() => true);

/** Every job, for master, weekly and manual runs, and for a PR whose changes cannot be classified. */
export function fullSelection(): Selection { return every; }

/** Preview deployment is independent of wider CI validation. */
export function previewInput(path: string): boolean {
  if (/(^|\/)(__tests__|__mocks__|__snapshots__|tests?|test-results|docs?|e2e|specs?|fixtures|server)(\/|$)/i.test(path)
    || /\.(mdx?|rst|txt|snap)$|\.(test|spec)\.[^/]+$/i.test(path)
    || /^frontend\/(app\/api\/|pages\/api\/|lib\/fusion\/|scripts\/|instrumentation\.ts$)/.test(path)) return false;
  return path.startsWith("frontend/") || /^packages\/(catalog-contracts|catalog-domain|fusion-read|http)\//.test(path)
    || ["scripts/frontend.cts", "package.json", "package-lock.json"].includes(path);
}

/** Unknown paths still run the full validation suite. Only frontend inputs trigger publication. */
export function selectJobs(files: readonly string[]): Selection {
  const selected = new Set<Job>(["tooling"]);
  const preview = files.some(previewInput);
  for (const file of files) {
    const rule = RULES.find(candidate => candidate.matches(file));
    if (!rule) return { ...every, preview };
    for (const job of rule.jobs) selected.add(job);
  }
  return files.length ? { ...selection(job => selected.has(job)), preview } : { ...every, preview };
}
