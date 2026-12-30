import assert from "node:assert/strict";
import test from "node:test";
import { selectJobs } from "../../scripts/ci/change-selection.mts";
import { GROUPS, parseGroups } from "../../scripts/ci/integration-groups.mts";
import { integrationEvidence } from "../../scripts/ci/integration-evidence.mts";
import type { CheckStatus } from "../../scripts/ci/report-model.mts";

test("observe before skipping, then enable filtering independently for each group", () => {
  const files = ["frontend/src/app.tsx"];
  assert.deepEqual(selectJobs(files).groups, GROUPS);
  assert.deepEqual(selectJobs(files).proposed, ["chain", "runtime"]);
  assert.deepEqual(selectJobs(files, ["database", "reader"]).groups, ["chain", "wallet", "runtime"]);
  const css = selectJobs(["frontend/app/globals.css"], GROUPS);
  assert.equal(css.frontend, true);
  assert.equal(css.integration, false);
  assert.deepEqual(selectJobs([...files, "tests/integration/indexer-wallet.test.mts"], GROUPS).groups, ["chain", "wallet", "runtime"]);
  assert.deepEqual(selectJobs(["frontend/src/fusion/wallet/approval.ts"], GROUPS).groups, ["chain", "wallet", "runtime"]);
});

test("selection fails closed on unclassified inputs, shared changes and selector changes", () => {
  for (const path of ["scripts/ci/changes.mts", "scripts/ci/integration-groups.mts", "package-lock.json",
    "contracts/test/a.js", "packages/indexer/db/example.sql", "tests/integration/new.test.mts", "unknown"])
    assert.deepEqual(selectJobs([path], GROUPS).groups, GROUPS);
  for (const raw of ["bad", "null", "{}", '["typo"]', '["database","database"]'])
    assert.equal(parseGroups(raw).kind, "error");
});

test("a single selected group can pass with intentional skips and no journal record", () => {
  const result = integrationEvidence('["wallet"]', { "indexer-wallet": "passed", "indexer-registration": "passed" }, {});
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") {
    assert.equal(result.value.passed, true);
    assert.equal(result.value.steps["indexer-reader"], "skipped");
    assert.equal(result.value.suites["test:index-chain"], "skipped");
  }
});

test("missing, failed, cancelled and skipped selected wallet checks block release", () => {
  for (const status of [undefined, "skipped", "failed", "cancelled"] as const) {
    const steps: Record<string, CheckStatus> = { "indexer-registration": "passed" };
    if (status) steps["indexer-wallet"] = status;
    const result = integrationEvidence('["wallet"]', steps, {});
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
      assert.equal(result.value.passed, false);
      assert.equal(result.value.steps["indexer-wallet"], !status || status === "skipped" ? "not-run" : status);
    }
  }
});

test("a successful wrapper cannot replace the chain suite record", () => {
  const missing = integrationEvidence('["chain"]', { suites: "passed" }, {});
  assert.equal(missing.kind === "ok" && missing.value.passed, false);
  const complete = integrationEvidence('["chain"]', { suites: "passed" }, { "test:index-chain": "passed" });
  assert.equal(complete.kind === "ok" && complete.value.passed, true);
  assert.equal(integrationEvidence("[]", {}, {}).kind, "error");
  assert.equal(integrationEvidence('["chain"]', { "indexer-wallet": "passed" }, {}).kind, "error");
});
