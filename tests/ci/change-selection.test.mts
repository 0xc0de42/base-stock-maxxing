import assert from "node:assert/strict";
import test from "node:test";
import { JOBS, fullSelection, previewInput, selectJobs, type Job } from "../../scripts/ci/change-selection.mts";

const selected = (files: readonly string[]) => {
  const selection = selectJobs(files);
  return JOBS.filter((job: Job) => selection[job]);
};

test("each application area selects its own jobs plus tooling", () => {
  assert.deepEqual(selected(["backend/src/indexing/main.ts"]), ["backend", "tooling", "integration", "image"]);
  assert.deepEqual(selected(["frontend/src/app.tsx"]), ["frontend", "tooling", "integration", "image"]);
  assert.deepEqual(selected(["contracts/src/FusionVault.sol"]), ["frontend", "contracts", "tooling", "integration", "image"]);
  assert.deepEqual(selected(["scripts/demo/local-rpc.cts", "tests/unit/tooling/local-rpc.test.cts"]),
    ["tooling", "integration", "image"]);
  assert.deepEqual(selected(["infra/aws/lightsail/main.tf"]), ["tooling", "infrastructure"]);
});

test("shared catalog packages reach both backend and frontend consumers", () => {
  assert.deepEqual(selected(["packages/catalog-contracts/src/index.ts"]),
    ["backend", "frontend", "tooling", "integration", "image"]);
});

test("indexer and migration fixtures run the backend checks without a frontend preview", () => {
  for (const path of ["packages/indexer/ponder.schema.ts", "scripts/indexer/postgres.mts", "tests/unit/indexing/env.test.mts"]) {
    assert.deepEqual(selected([path]), ["backend", "tooling", "integration", "image"]);
  }
  assert.deepEqual(selected(["scripts/baseline/run.mts"]), ["backend", "tooling", "image"]);
});

test("docs-only PRs check source layout in the selection job", () => {
  assert.deepEqual(selected(["docs/architecture/CI-CD.md", "README.md"]), []);
  assert.deepEqual(selected(["docs/script.ts"]), ["tooling"]);
  assert.deepEqual(selected(["docs/guide.md", "scripts/ci/report.mts"]), ["tooling"]);
});

test("unknown workflow, root configuration, shared helpers, unknown paths and an empty diff select every job", () => {
  for (const files of [[".github/workflows/new.yml"], ["package-lock.json"], ["tsconfig.tools.json"],
    ["tests/helpers/paths.cts"], ["scripts/run.cts"], ["somewhere/new.txt"], ["docs/a.md", "compose.yaml"], []])
    assert.deepEqual(selectJobs(files), fullSelection(), files.join(", "));
});

test("selection is the union over every changed file", () => {
  assert.deepEqual(selected(["docs/a.md", "infra/x.tf", "backend/src/a.ts"]),
    ["backend", "tooling", "integration", "image", "infrastructure"]);
});

test("selector changes in PR 42 require full integration while preview-only edits need tooling", () => {
  const files = [
    ".github/workflows/build-preview.yml", ".github/workflows/validate.yml",
    ".github/workflows/close-preview.yml", ".github/workflows/expire-previews.yml",
    "docs/architecture/CI-CD.md", "scripts/ci/change-selection.mts", "scripts/ci/changes.mts",
    "scripts/ci/expire-previews.mts", "scripts/ci/preview-publish.mts", "scripts/ci/report-model.mts",
    "tests/ci/change-selection.test.mts", "tests/ci/expire-previews.test.mts",
  ];
  assert.deepEqual(selected(files), ["tooling", "integration"]);
  assert.deepEqual(selected(["scripts/ci/preview-publish.mts", ".github/workflows/build-preview.yml"]), ["tooling"]);
  assert.deepEqual(selected([...files, "frontend/src/app.tsx"]), ["frontend", "tooling", "integration", "image"]);
  assert.deepEqual(selected([...files, ".github/workflows/terraform.yml"]), ["tooling", "integration", "infrastructure"]);
  assert.deepEqual(selectJobs([...files, ".github/workflows/deploy-lightsail.yml"]), fullSelection());
});

test("test-only changes keep their suites and protect fixtures copied into the indexer", () => {
  assert.deepEqual(selected(["tests/browser/wallet.mts", "tests/unit/frontend/app.test.mts"]), ["frontend", "tooling"]);
  assert.deepEqual(selected(["tests/integration/reader.test.mts"]), ["tooling", "integration"]);
  assert.deepEqual(selected(["tests/unit/tooling/example.test.cts"]), ["tooling"]);
  assert.deepEqual(selected(["tests/unit/catalog/fixtures/clanker-logs.json"]), ["backend", "tooling", "image"]);
});

test("private Docker targets follow the independent indexer inputs", () => {
  for (const path of ["frontend/app/globals.css", "contracts/test/a.js", "backend/src/http/app.ts"]) {
    assert.equal(selectJobs([path]).image, true);
    assert.equal(selectJobs([path]).indexerImages, false);
  }
  for (const path of ["docker/indexer.Dockerfile", "packages/indexer/src/main.ts", "package-lock.json",
    "backend/src/catalog/cstockListing.json", "tests/unit/catalog/fixtures/clanker-logs.json", ".dockerignore"])
    assert.equal(selectJobs(["frontend/app/globals.css", path]).indexerImages, true);
});

test("frontend tests, API routes and docs alone do not publish, mixed UI changes do", () => {
  for (const path of ["frontend/docs/demo.png", "frontend/app/api/stocks/route.ts", "frontend/src/live/server/query.ts",
    "frontend/src/ui.test.tsx", "frontend/test/a.ts", "packages/http/tests/client.ts", "tests/fixtures/frontend/a.json"]) {
    assert.equal([path].some(previewInput), false, path);
    assert.equal([path, "frontend/app/globals.css"].some(previewInput), true, path);
  }
});

test("catalog inputs copied into the indexer independently trigger its image build", () => {
  for (const path of ["backend/src/catalog/clankerTrending.ts", "backend/src/catalog/cstockPools.json"])
    assert.equal(selectJobs([path]).indexerImages, true, path);
});
