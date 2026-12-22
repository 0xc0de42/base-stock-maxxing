import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { fixture } from "../ci/staging-fixture.mjs";
import { populateBatch, recoverRelease, type Host } from "../../scripts/deploy/staging-release.mjs";

function recorder(job: (body: string) => ReturnType<Host>) {
  const operations: Array<{ operation: string; body: string }> = [];
  const host: Host = async (body, operation) => {
    operations.push({ operation, body });
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}`);
    if (operation === "populate-demo-batch") return job(body);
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
