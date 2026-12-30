import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { fixture } from "../ci/staging-fixture.mjs";
import { appendBatch, populateBatch, recoverRelease, type Host } from "../../scripts/deploy/staging-release.mjs";

function recorder(job: (body: string) => ReturnType<Host>, lastCompleted: Awaited<ReturnType<Host>> = ok('{"sha":null,"historyBounded":true}\n')) {
  const operations: Array<{ operation: string; body: string }> = [];
  const host: Host = async (body, operation) => {
    operations.push({ operation, body });
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}`);
    if (operation === "populate-demo-batch") return job(body);
    if (operation === "last-completed-batch") return lastCompleted;
    if (operation === "release-phase") return ok("committed\n");
    return ok("");
  };
  return { host, operations };
}

const plan = fixture();
const complete = JSON.stringify({ check: "demo-batch", status: "complete", sha: plan.sourceSha, resumed: false, start: 10, end: 90,
  manifest: { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } });

test("populate leases the committed release, runs one batch job and always releases the lease", async () => {
  const { host, operations } = recorder(async () => ok(complete + "\n0\n"));
  const result = await populateBatch(host, plan);
  assert.deepEqual(result, ok(JSON.parse(complete)));
  assert.deepEqual(operations.map(item => item.operation), ["lease-demo-batch", "populate-demo-batch", "release-demo-batch-lease"]);
  const [lease, job, release] = operations.map(item => item.body);
  assert.match(lease, /test ! -e '\/opt\/base-stock\/deployment\.active'/);
  assert.match(lease, /= committed\n/);
  // Anvil and Caddy must be the exact preserved containers before the batch writes.
  assert.match(job, new RegExp(plan.before.containers.anvil.id));
  assert.match(job, new RegExp(plan.before.containers.ingress.id));
  assert.match(job, /--profile jobs run --rm --no-deps -T /);
  assert.match(job, new RegExp("bootstrap\\.cjs --batch '" + plan.sourceSha + "'"));
  assert.match(job, new RegExp("DEMO_WALLET_RPC_ORIGIN=" + plan.before.origins.wallet.replaceAll(".", "\\.")));
  assert.doesNotMatch(job, /\b(up|stop|restart|down|rm)\b.*\banvil\b/);
  assert.match(release, /docker stop --time 90 'fusion-lightsail-batch-/);
  assert.match(release, /rm -f '\/opt\/base-stock\/deployment\.active'/);
});

test("a failed or unreachable batch job still releases the lease and returns a stable code", async () => {
  for (const job of [
    async () => ok(JSON.stringify({ check: "demo-batch", status: "failed", sha: plan.sourceSha, phase: "funded", code: "BATCH_ORIGINALS_FAILED",
      manifest: { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } }) + "\n1\n"),
    async () => err({ code: "DEPLOY_COMMAND_FAILED", operation: "populate-demo-batch" }),
    async () => ok("Error: https://secret@example.invalid exploded\n1\n"),
  ]) {
    const { host, operations } = recorder(job);
    const result = await populateBatch(host, plan);
    assert.equal(operations.at(-1)?.operation, "release-demo-batch-lease");
    if (result.kind === "ok") assert.equal(result.value.status, "failed");
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }
});

const failedJob = JSON.stringify({ check: "demo-batch", status: "failed", sha: plan.sourceSha, phase: "funded", code: "BATCH_ORIGINALS_FAILED",
  manifest: { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } }) + "\n1\n";

const batchOperations = ["last-completed-batch", "lease-demo-batch", "populate-demo-batch", "release-demo-batch-lease"];

function captureLog(t: test.TestContext) {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  return lines;
}

test("a failed batch fails its step, names the deployed release and touches only its own lease", async t => {
  const lines = captureLog(t);
  const { host, operations } = recorder(async () => ok(failedJob));
  assert.deepEqual(await appendBatch(host, plan), err({ code: "DEMO_BATCH_FAILED", operation: "BATCH_ORIGINALS_FAILED" }));
  assert.deepEqual(operations.map(item => item.operation), batchOperations);
  assert.match(lines.at(-1) ?? "", new RegExp(`^::error title=Demo batch failed::Staging is deployed at ${plan.sourceSha}\\.`));
});

test("a completed batch passes its step", async t => {
  const lines = captureLog(t);
  const { host } = recorder(async () => ok(complete + "\n0\n"));
  assert.deepEqual(await appendBatch(host, plan), ok(undefined));
  assert.equal(JSON.parse(lines.at(-1) ?? "").status, "complete");
});

const since = "a".repeat(40);
const lastCompleted = ok(JSON.stringify({ sha: since, historyBounded: true }) + "\n");

test("a release without contract or demo changes skips the batch, says why and passes", async t => {
  const lines = captureLog(t);
  const { host, operations } = recorder(async () => assert.fail("no batch may run"), lastCompleted);
  const compared: string[][] = [];
  const result = await appendBatch(host, plan, async (base, head) => {
    compared.push([base, head]);
    return ok(["backend/src/indexing/main.ts", "frontend/src/app.tsx"]);
  });
  assert.deepEqual(result, ok(undefined));
  assert.deepEqual(compared, [[since, plan.sourceSha]]);
  assert.deepEqual(operations.map(item => item.operation), ["last-completed-batch"], "a skip takes no lease");
  assert.match(operations[0].body, new RegExp("^docker exec '" + plan.before.containers.anvil.id + "' node "));
  assert.deepEqual(JSON.parse(lines[0]), { check: "staging-populate", status: "skipped", sourceSha: plan.sourceSha, reason: "DEMO_UNCHANGED", since });
  assert.match(lines[1], /^::notice title=Demo batch skipped::/);
});

test("a contract or demo change since the last completed batch runs one, and only a comparison can skip it", async t => {
  const lines = captureLog(t);
  const unavailable = err({ code: "DEPLOY_COMMAND_FAILED" });
  for (const [completed, comparison, expected] of [
    [lastCompleted, ok(["frontend/src/app.tsx", "scripts/demo/showcase.ts"]),
      { reason: "DEMO_CHANGED", since, changedFiles: 1, examples: ["scripts/demo/showcase.ts"] }],
    [ok('{"sha":null,"historyBounded":true}\n'), ok([]), { reason: "NO_COMPLETED_BATCH" }],
    [unavailable, ok([]), { reason: "COMPLETED_BATCH_UNREADABLE", code: "DEPLOY_COMMAND_FAILED" }],
    [ok("not json"), ok([]), { reason: "COMPLETED_BATCH_UNREADABLE", code: "COMPLETED_BATCH_INVALID" }],
    [lastCompleted, unavailable, { reason: "COMMITS_NOT_COMPARABLE", since, code: "DEPLOY_COMMAND_FAILED" }],
  ] as const) {
    lines.length = 0;
    const { host, operations } = recorder(async () => ok(complete + "\n0\n"), completed);
    const compare = async () => comparison.kind === "ok" ? ok([...comparison.value]) : comparison;
    assert.deepEqual(await appendBatch(host, plan, compare), ok(undefined));
    assert.deepEqual(JSON.parse(lines[0]), { check: "staging-populate", status: "running", sourceSha: plan.sourceSha, ...expected });
    assert.deepEqual(operations.map(item => item.operation), batchOperations);
  }
});

test("no batch runs on an Anvil without a history limit, whatever changed", async t => {
  const lines = captureLog(t);
  for (const sha of [null, since]) {
    lines.length = 0;
    const { host, operations } = recorder(async () => assert.fail("no batch may run"), ok(JSON.stringify({ sha, historyBounded: false }) + "\n"));
    assert.deepEqual(await appendBatch(host, plan, async () => ok(["scripts/demo/showcase.ts"])), ok(undefined));
    assert.deepEqual(operations.map(item => item.operation), ["last-completed-batch"], "a skip takes no lease");
    assert.equal(JSON.parse(lines[0]).reason, "ANVIL_HISTORY_UNBOUNDED");
    assert.match(lines[1], /^::warning title=Demo batch skipped::/);
  }
});

test("a failed batch does not hide the change from the next release", async t => {
  captureLog(t);
  // Both releases compare with the same completed commit, so the second still sees the first one's demo change.
  const changes = [["scripts/demo/showcase.ts"], ["scripts/demo/showcase.ts", "frontend/src/app.tsx"]];
  let jobs = 0;
  for (const files of changes) {
    const { host } = recorder(async () => { jobs++; return ok(jobs === 1 ? failedJob : complete + "\n0\n"); }, lastCompleted);
    const result = await appendBatch(host, plan, async base => { assert.equal(base, since); return ok(files); });
    assert.equal(result.kind, jobs === 1 ? "error" : "ok");
  }
  assert.equal(jobs, 2);
});

test("populate refuses to start when the lease or committed phase is not available", async () => {
  const operations: string[] = [];
  const host: Host = async (_body, operation) => {
    operations.push(operation);
    return operation === "lease-demo-batch" ? err({ code: "DEPLOY_COMMAND_FAILED", operation }) : ok("");
  };
  assert.equal((await populateBatch(host, plan)).kind, "error");
  assert.deepEqual(operations, ["lease-demo-batch"]);
});

test("recovery of a committed release stops a leftover batch job before retiring the lease", async () => {
  const { host, operations } = recorder(async () => ok(""));
  const result = await recoverRelease(host, plan, "dpl_candidate", "dpl_previous", async () => ok(undefined));
  assert.equal(result.kind, "ok");
  const retire = operations.find(item => item.operation === "retire-completed-lease");
  assert(retire);
  assert.ok(retire.body.indexOf("docker stop --time 90") < retire.body.indexOf("rm -f '/opt/base-stock/deployment.active'"));
});
