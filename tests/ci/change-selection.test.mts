import assert from "node:assert/strict";
import test from "node:test";
import { JOBS, fullSelection, selectJobs, type Job } from "../../scripts/ci/change-selection.mts";

const selected = (files: readonly string[]) => {
  const selection = selectJobs(files);
  return JOBS.filter((job: Job) => selection[job]);
};

test("each area selects its own jobs plus the always-on tooling job", () => {
  assert.deepEqual(selected(["backend/src/indexing/main.ts"]), ["backend", "tooling", "integration", "image"]);
  assert.deepEqual(selected(["frontend/src/app.tsx"]), ["frontend", "tooling", "integration", "image", "preview"]);
  assert.deepEqual(selected(["contracts/src/FusionVault.sol"]), ["frontend", "contracts", "tooling", "integration", "image"]);
  assert.deepEqual(selected(["scripts/demo/local-rpc.cts", "tests/unit/tooling/local-rpc.test.cts"]),
    ["tooling", "integration", "image"]);
  assert.deepEqual(selected(["infra/aws/lightsail/main.tf"]), ["tooling", "infrastructure"]);
});

test("shared catalog packages reach both backend and frontend consumers", () => {
  assert.deepEqual(selected(["packages/catalog-contracts/src/index.ts"]),
    ["backend", "frontend", "tooling", "integration", "image", "preview"]);
});

test("indexer and migration fixtures run the backend checks without a frontend preview", () => {
  for (const path of ["packages/indexer/ponder.schema.ts", "scripts/indexer/postgres.mts", "tests/unit/indexing/env.test.mts"]) {
    assert.deepEqual(selected([path]), ["backend", "tooling", "integration", "image"]);
  }
  assert.deepEqual(selected(["scripts/baseline/run.mts"]), ["backend", "tooling", "image"]);
});

test("documentation-only changes run only the repository layout and tooling checks", () => {
  assert.deepEqual(selected(["docs/architecture/CI-CD.md", "README.md"]), ["tooling"]);
});

test("workflow, root configuration, shared helpers, unknown paths and an empty diff run validation without forcing publication", () => {
  for (const files of [[".github/workflows/validate.yml"], ["package-lock.json"], ["tsconfig.tools.json"],
    ["tests/helpers/paths.cts"], ["scripts/run.cts"], ["somewhere/new.txt"], ["docs/a.md", "compose.yaml"], []])
    assert.deepEqual(selectJobs(files), { ...fullSelection(), preview: files.includes("package-lock.json") }, files.join(", "));
});

test("selection is the union over every changed file", () => {
  assert.deepEqual(selected(["docs/a.md", "infra/x.tf", "backend/src/a.ts"]),
    ["backend", "tooling", "integration", "image", "infrastructure"]);
});

test("frontend tests, API routes and docs alone do not publish, mixed UI changes do", () => {
  for (const path of ["frontend/docs/demo.png", "frontend/app/api/stocks/route.ts", "frontend/src/live/server/query.ts",
    "frontend/src/ui.test.tsx", "frontend/test/a.ts", "packages/http/tests/client.ts", "tests/fixtures/frontend/a.json"]) {
    assert.equal(selectJobs([path]).preview, false, path);
    assert.equal(selectJobs([path, "frontend/app/globals.css"]).preview, true, path);
  }
});
