import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { APP_ORIGIN } from "../../scripts/deploy/staging-policy.mjs";
import { POPULATE_TIMEOUT_SECONDS, parsePopulateOutput, populateBody, populateEvidence } from "../../scripts/deploy/staging-populate.mjs";
import { STAGING_APP_ORIGIN } from "../../scripts/demo/batch/endpoints.js";
import type { BatchOutcome } from "../../scripts/demo/batch/journal.js";

const sha = "4".repeat(40);

test("the batch driver outcome is the contract the release parser accepts", () => {
  const outcomes: BatchOutcome[] = [
    { check: "demo-batch", status: "complete", sha, resumed: true, start: 5, end: 9 },
    { check: "demo-batch", status: "failed", sha, phase: "unreserved", code: "BATCH_PRECONDITION_FAILED" },
  ];
  for (const outcome of outcomes) {
    const parsed = parsePopulateOutput(JSON.stringify(outcome) + "\n" + (outcome.status === "complete" ? "0" : "1") + "\n", sha);
    assert.deepEqual(parsed, { kind: "ok", value: outcome });
  }
});

test("only a well-formed final line for this commit with a consistent exit status is accepted", () => {
  const complete = JSON.stringify({ check: "demo-batch", status: "complete", sha, resumed: false, start: 1, end: 2 });
  for (const [text, code] of [
    [complete + "\n1", "BATCH_OUTCOME_INCONSISTENT"],
    [JSON.stringify({ check: "demo-batch", status: "failed", sha, phase: "funded", code: "X_Y_Z" }) + "\n0", "BATCH_OUTCOME_INCONSISTENT"],
    [complete.replace(sha, "5".repeat(40)) + "\n0", "BATCH_OUTCOME_UNREADABLE"],
    [JSON.stringify({ check: "demo-batch", status: "failed", sha, phase: "funded", code: "fetch https://key failed" }) + "\n1", "BATCH_OUTCOME_UNREADABLE"],
    ["Error: boom\n1", "BATCH_OUTCOME_UNREADABLE"],
    [complete, "BATCH_OUTCOME_UNREADABLE"],
    [JSON.stringify({ ...JSON.parse(complete), extra: "x" }) + "\n0", "BATCH_OUTCOME_UNREADABLE"],
  ] as const) assert.deepEqual(parsePopulateOutput(text, sha), { kind: "error", error: { code } });
});

test("release evidence reports a batch failure without a rollback signal", () => {
  assert.deepEqual(populateEvidence(sha, { kind: "error", error: { code: "DEPLOY_COMMAND_FAILED", operation: "populate-demo-batch" } }),
    { check: "staging-populate", status: "failed", sourceSha: sha, phase: "unknown", code: "DEPLOY_COMMAND_FAILED" });
  assert.deepEqual(populateEvidence(sha, { kind: "ok", value: { check: "demo-batch", status: "complete", sha, resumed: false, start: 1, end: 7 } }),
    { check: "staging-populate", status: "complete", sourceSha: sha, resumed: false, startBlock: 1, endBlock: 7 });
});

test("the batch reads the stable staging alias and the configured wallet origin", () => {
  assert.equal(STAGING_APP_ORIGIN, APP_ORIGIN);
  const body = populateBody("docker compose -f a.yaml", "/opt/base-stock/releases/x", sha, "https://rpc-stg.example.com");
  assert.match(body, /-e 'FRONTEND_URL=https:\/\/fusion-stg\.vercel\.app'/);
  assert.match(body, /-e 'DEMO_WALLET_RPC_ORIGIN=https:\/\/rpc-stg\.example\.com'/);
  assert.match(body, new RegExp(`timeout --signal=TERM --kill-after=60s ${POPULATE_TIMEOUT_SECONDS} `));
  assert.match(body, /> '\/opt\/base-stock\/releases\/x\/populate\.log' 2>&1 \|\| status=\$\?/);
});

test("populate runs only after commit and its result never fails or rolls back the release", () => {
  const source = readFileSync("scripts/deploy/staging-release.mts", "utf8");
  const main = source.slice(source.indexOf("async function main()"));
  assert.ok(main.indexOf('status: "committed"') < main.indexOf("await populate(host, plan)"));
  assert.match(main, /const evidence = populateEvidence\(sha, batch\);\n.*\n.*\n  return result;/);
  const policy = readFileSync("scripts/deploy/staging-policy.mts", "utf8");
  assert.doesNotMatch(policy.slice(policy.indexOf("export async function coordinateRelease")), /populate/);
});

test("the rollout step allows the batch and refreshes the role before closing SSH", () => {
  const workflow = readFileSync(".github/workflows/deploy-lightsail.yml", "utf8");
  const release = workflow.slice(workflow.indexOf("id: release"));
  const minutes = Number(/timeout-minutes: (\d+)/.exec(release)?.[1]);
  assert.ok(minutes * 60 >= POPULATE_TIMEOUT_SECONDS + 35 * 60, "release step must cover the rollout plus the batch");
  const refresh = workflow.indexOf("Refresh the deployment role session before closing SSH access");
  const close = workflow.indexOf("Close temporary SSH access and remove credentials");
  assert.ok(refresh > 0 && refresh < close);
  assert.match(workflow.slice(refresh, close), /if: always\(\) && \(steps\.access\.outcome == 'success'/);
});
