import assert from "node:assert/strict";
import test from "node:test";
import { err, ok } from "@fusion/catalog-contracts";
import { verifiedRevision, releaseDecision, type HistoryReader } from "../../scripts/ci/staging-decision.mts";

const deployed = "a".repeat(40);
const prior = "b".repeat(40);
const target = "c".repeat(40);
const run = (id: number, head_sha: string) => ({
  id, head_sha, event: "push", head_branch: "master", path: ".github/workflows/validate.yml", conclusion: "success", run_attempt: 1,
});
const history = [run(3, target), run(2, prior), run(1, deployed)];
function reader(runs: unknown = history, release = "success"): HistoryReader {
  return async path => {
    if (path.startsWith("workflows/")) return ok({ workflow_runs: runs });
    const skip = path.startsWith("runs/2/");
    return ok({ total_count: 1, jobs: [{
      name: skip ? "Select validation jobs" : "Deploy staging / Activate and verify staging",
      head_sha: skip ? prior : deployed, conclusion: "success",
      steps: [{ name: skip ? "Record documentation-only staging skip" : "Record verified staging revision",
        conclusion: skip ? "success" : release }],
    }] });
  };
}

test("traverse documented skips back to the verified release and compare the whole change set", async () => {
  const previous = await verifiedRevision(target, "3", reader());
  assert.deepEqual(previous, ok(deployed));
  assert.deepEqual(releaseDecision(previous, ok(["docs/guide.md", "README.md"]), true),
    { deploy: false, reason: "DOCUMENTATION_ONLY" });
  for (const paths of [[], ["docs/a.md", "backend/src/server.ts"], ["scripts/ci/changes.mts"], ["docs/script.ts"]])
    assert.equal(releaseDecision(previous, ok(paths), true).deploy, true);
  assert.equal(releaseDecision(previous, ok(["README.md"]), false).deploy, true);
  assert.equal(releaseDecision(previous, err({ code: "INCOMPLETE_DIFF" }), true).deploy, true);
});

test("failed deployments, incomplete history, reruns, rollbacks and overlapping pushes keep the release path", async () => {
  for (const read of [
    reader([history[0], { ...history[1], conclusion: "failure" }, history[2]]),
    reader([history[0], { ...history[1], run_attempt: 2 }]),
    reader([run(4, prior), ...history]), reader(history, "skipped"), reader([]), reader("bad"),
    async () => err({ code: "HISTORY_UNAVAILABLE" as const }),
  ]) {
    const previous = await verifiedRevision(target, "3", read);
    assert.equal(previous.kind, "error");
    assert.equal(releaseDecision(previous, ok(["docs/change.md"]), true).deploy, true);
  }
});
