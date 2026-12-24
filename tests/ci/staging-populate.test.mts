import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { APP_ORIGIN } from "../../scripts/deploy/staging-policy.mjs";
import { POPULATE_TIMEOUT_SECONDS, parsePopulateOutput, populateBody, populateEvidence } from "../../scripts/deploy/staging-populate.mjs";
import { STAGING_APP_ORIGIN } from "../../scripts/demo/batch/endpoints.js";
import type { BatchOutcome } from "../../scripts/demo/batch/journal.js";

const sha = "4".repeat(40);
const zero = { verified: 0, failed: 0, pending: 0, blocked: 0, planned: 0, unverified: 0, invalid: 0, missing: 0 };
const written = { status: "written", summary: { status: "complete", launches: 132, byStatus: { ...zero, verified: 132 },
  gasUsed: { value: "123456", missing: 0 }, feeWei: { value: "789", missing: 0 }, spentUsdc: { value: "1000000", missing: 0 },
  blocks: { first: 6, last: { kind: "some", value: 9 } } } } as const;
const unavailable = { status: "unavailable", code: "BATCH_NOT_RESERVED" } as const;

test("the batch driver outcome is the contract the release parser accepts", () => {
  const outcomes: BatchOutcome[] = [
    { check: "demo-batch", status: "complete", sha, resumed: true, start: 5, end: 9, manifest: written },
    { check: "demo-batch", status: "failed", sha, phase: "unreserved", code: "BATCH_PRECONDITION_FAILED", manifest: unavailable },
    { check: "demo-batch", status: "failed", sha, phase: "originals", code: "BATCH_CURATED_FAILED",
      manifest: { status: "written", summary: { ...written.summary, status: "partial", byStatus: { ...zero, verified: 96, missing: 36 },
        blocks: { first: 6, last: { kind: "none" } } } } },
  ];
  for (const outcome of outcomes) {
    const parsed = parsePopulateOutput(JSON.stringify(outcome) + "\n" + (outcome.status === "complete" ? "0" : "1") + "\n", sha);
    assert.deepEqual(parsed, { kind: "ok", value: outcome });
  }
});

test("only a well-formed final line for this commit with a consistent exit status is accepted", () => {
  const outcome = { check: "demo-batch", status: "complete", sha, resumed: false, start: 1, end: 2, manifest: written };
  const complete = JSON.stringify(outcome);
  for (const [text, code] of [
    [complete + "\n1", "BATCH_OUTCOME_INCONSISTENT"],
    [JSON.stringify({ check: "demo-batch", status: "failed", sha, phase: "funded", code: "X_Y_Z", manifest: unavailable }) + "\n0", "BATCH_OUTCOME_INCONSISTENT"],
    [complete.replace(sha, "5".repeat(40)) + "\n0", "BATCH_OUTCOME_UNREADABLE"],
    [JSON.stringify({ check: "demo-batch", status: "failed", sha, phase: "funded", code: "fetch https://key failed" }) + "\n1", "BATCH_OUTCOME_UNREADABLE"],
    ["Error: boom\n1", "BATCH_OUTCOME_UNREADABLE"],
    [complete, "BATCH_OUTCOME_UNREADABLE"],
    [JSON.stringify({ ...JSON.parse(complete), extra: "x" }) + "\n0", "BATCH_OUTCOME_UNREADABLE"],
    // The manifest report is part of the contract: required, strict, and never a raw message.
    [JSON.stringify({ ...outcome, manifest: undefined }) + "\n0", "BATCH_OUTCOME_UNREADABLE"],
    [JSON.stringify({ ...outcome, manifest: { status: "unavailable", code: "ENOENT: /demo/x" } }) + "\n0", "BATCH_OUTCOME_UNREADABLE"],
    [JSON.stringify({ ...outcome, manifest: { ...written, summary: { ...written.summary, gasUsed: { value: "-1", missing: 0 } } } }) + "\n0",
      "BATCH_OUTCOME_UNREADABLE"],
    [JSON.stringify({ ...outcome, manifest: { ...written, summary: { ...written.summary, blocks: { first: 6, last: null } } } }) + "\n0",
      "BATCH_OUTCOME_UNREADABLE"],
  ] as const) assert.deepEqual(parsePopulateOutput(text, sha), { kind: "error", error: { code } });
});

test("the host returns the job's last non-empty line, even when the log ends with blank lines", () => {
  const failed = { check: "demo-batch", status: "failed", sha, phase: "funded", code: "BATCH_ORIGINALS_FAILED", manifest: unavailable };
  const directory = mkdtempSync(path.join(tmpdir(), "populate-"));
  try {
    // Stands in for `docker compose`: progress, the outcome line, then trailing blank output, as seen on staging.
    const job = path.join(directory, "job");
    writeFileSync(job, `#!/bin/sh\necho 'fetch failed'\necho '${JSON.stringify(failed)}'\necho\necho '  '\nexit 1\n`);
    chmodSync(job, 0o700);
    const output = execFileSync("bash", ["-c", "set -euo pipefail\n" + populateBody(job, directory, sha, "https://rpc-stg.example.com")],
      { encoding: "utf8" });
    assert.deepEqual(parsePopulateOutput(output, sha), { kind: "ok", value: failed });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("release evidence reports a batch failure without a rollback signal and carries the manifest summary", () => {
  assert.deepEqual(populateEvidence(sha, { kind: "error", error: { code: "DEPLOY_COMMAND_FAILED", operation: "populate-demo-batch" } }),
    { check: "staging-populate", status: "failed", sourceSha: sha, phase: "unknown", code: "DEPLOY_COMMAND_FAILED",
      manifest: { status: "unavailable", code: "DEPLOY_COMMAND_FAILED" } });
  assert.deepEqual(populateEvidence(sha, { kind: "ok", value: { check: "demo-batch", status: "complete", sha, resumed: false, start: 1, end: 7,
    manifest: written } }),
    { check: "staging-populate", status: "complete", sourceSha: sha, resumed: false, startBlock: 1, endBlock: 7, manifest: written });
});

test("the batch reads the stable staging alias and the configured wallet origin", () => {
  assert.equal(STAGING_APP_ORIGIN, APP_ORIGIN);
  const body = populateBody("docker compose -f a.yaml", "/opt/base-stock/releases/x", sha, "https://rpc-stg.example.com");
  assert.match(body, /-e 'FRONTEND_URL=https:\/\/fusion-stg\.vercel\.app'/);
  assert.match(body, /-e 'DEMO_WALLET_RPC_ORIGIN=https:\/\/rpc-stg\.example\.com'/);
  assert.match(body, new RegExp(`timeout --signal=TERM --kill-after=60s ${POPULATE_TIMEOUT_SECONDS} `));
  assert.match(body, /> '\/opt\/base-stock\/releases\/x\/populate\.log' 2>&1 \|\| status=\$\?/);
});

test("the batch is its own step after a successful release and never reaches the rollback coordinator", () => {
  const source = readFileSync("scripts/deploy/staging-release.mts", "utf8");
  const main = source.slice(source.indexOf("async function main()"));
  const coordinated = main.slice(main.indexOf("coordinateRelease("), main.indexOf("// Adapters allow CI"));
  assert.match(coordinated, /status: "committed"/);
  assert.doesNotMatch(coordinated, /populate|appendBatch/i);
  const workflow = readFileSync(".github/workflows/deploy-lightsail.yml", "utf8");
  const step = (marker: string) => {
    const start = workflow.lastIndexOf("      - name:", workflow.indexOf(marker));
    const end = workflow.indexOf("      - name:", start + 1);
    return workflow.slice(start, end < 0 ? undefined : end);
  };
  assert.match(step("id: release"), /staging-release\.mts release /);
  // The default condition is success(), and pipefail carries the batch's exit status through tee.
  const batch = step("id: batch");
  assert.ok(workflow.indexOf("id: release") < workflow.indexOf("id: batch"));
  assert.match(batch, /staging-release\.mts populate /);
  assert.match(batch, /set -euo pipefail/);
  assert.doesNotMatch(batch, /^        (?:if|continue-on-error):/m);
  assert.doesNotMatch(batch, /secrets\./);
  // The batch compares commits, and the checkout has no credentials left to fetch a missing one.
  const rollout = workflow.slice(workflow.indexOf("name: Activate and verify staging"));
  assert.match(rollout.slice(0, rollout.indexOf("actions/setup-node")), /^          fetch-depth: 0$/m);
  // Recovery and SSH closing follow the batch and run whatever its outcome.
  for (const name of ["Recover any uncommitted", "Refresh the deployment role", "Close temporary SSH access and remove"]) {
    assert.ok(workflow.indexOf(name) > workflow.indexOf("id: batch"), name);
    const condition = /^        if: (.*)$/m.exec(step(name))?.[1] ?? "";
    assert.match(condition, /^always\(\) && /, name);
    assert.doesNotMatch(condition, /steps\.batch/, name);
  }
  const policy = readFileSync("scripts/deploy/staging-policy.mts", "utf8");
  assert.doesNotMatch(policy.slice(policy.indexOf("export async function coordinateRelease")), /populate/);
});

test("the rollout allows the release and its batch, and refreshes the role before closing SSH", () => {
  const workflow = readFileSync(".github/workflows/deploy-lightsail.yml", "utf8");
  const minutes = (from: string) => Number(/timeout-minutes: (\d+)/.exec(workflow.slice(workflow.indexOf(from)))?.[1]);
  assert.ok(minutes("id: release") >= 35, "release step must cover the rollout");
  assert.ok(minutes("id: batch") * 60 >= POPULATE_TIMEOUT_SECONDS + 5 * 60, "batch step must cover the job and its lease");
  const steps = minutes("id: release") + minutes("id: batch") + minutes("Recover any uncommitted");
  assert.ok(minutes("name: Activate and verify staging") >= steps + 15, "the job must outlast its steps");
  const refresh = workflow.indexOf("Refresh the deployment role session before closing SSH access");
  const close = workflow.indexOf("Close temporary SSH access and remove credentials");
  assert.ok(refresh > 0 && refresh < close);
  assert.match(workflow.slice(refresh, close), /if: always\(\) && \(steps\.access\.outcome == 'success'/);
});
