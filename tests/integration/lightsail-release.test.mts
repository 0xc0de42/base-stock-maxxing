import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { fixture } from "../ci/staging-fixture.mjs";
import { COMPOSE_PROJECT, VERCEL_PROJECT, VERCEL_TEAM, coordinateRelease, type Container, type ReleaseStep } from "../../scripts/deploy/staging-policy.mjs";
import { applyApplication, recoverRelease, restoreApplications, type Host } from "../../scripts/deploy/staging-release.mjs";
import { rollbackAction } from "../../scripts/ci/vercel-deployment-policy.mjs";

const successSteps: ReleaseStep[] = ["prepare", "apply", "activate", "finalize", "verify", "commit"];

test("release commits only after both candidate-only authorization and final alias verification", async () => {
  const calls: ReleaseStep[] = [];
  const result = await coordinateRelease(async step => { calls.push(step); return ok(undefined); });
  assert.equal(result.kind, "ok");
  assert.deepEqual(calls, successSteps);
});

for (const failed of successSteps) {
  test(`${failed} failure restores the frontend before restoring application containers`, async () => {
    const calls: ReleaseStep[] = [];
    const result = await coordinateRelease(async step => {
      calls.push(step);
      return step === failed ? err({ code: "INJECTED_FAILURE", operation: step }) : ok(undefined);
    });
    assert.equal(result.kind, "error");
    assert.deepEqual(calls, [...successSteps.slice(0, successSteps.indexOf(failed) + 1), "frontend-rollback", "host-rollback"]);
    if (failed !== "commit") assert.equal(calls.includes("commit"), false);
  });
}

test("an exception or failed alias restoration cannot silently skip host rollback", async () => {
  const calls: ReleaseStep[] = [];
  const result = await coordinateRelease(async step => {
    calls.push(step);
    if (step === "activate") throw new Error("private provider response");
    if (step === "frontend-rollback") return err({ code: "ALIAS_OWNERSHIP_CHANGED" });
    return ok(undefined);
  });
  assert.deepEqual(calls.slice(-2), ["frontend-rollback", "host-rollback"]);
  assert.deepEqual(result, err({ code: "RELEASE_ROLLBACK_FAILED", operation: "ALIAS_OWNERSHIP_CHANGED" }));
  assert.doesNotMatch(JSON.stringify(result), /private provider response/);
});

function adapter(t: test.TestContext, initialPhase: string) {
  const plan = fixture();
  const candidateImage = "sha256:" + "9".repeat(64);
  const commands: Array<{ operation: string; body: string }> = [];
  let phase = initialPhase;
  let replacement = initialPhase === "applied";
  const inspect = (container: Container) => ({ ...container, project: COMPOSE_PROJECT,
    configFiles: container.configFiles.join(","),
    ports: container.ports.map(binding => ({ port: binding.port, binding: { HostIp: binding.hostIp, HostPort: binding.hostPort } })),
    mounts: container.mounts.map(mount => ({ Type: mount.type, Name: mount.name, Destination: mount.destination, RW: mount.writable })) });
  const host: Host = async (body, operation) => {
    commands.push({ body, operation });
    // Parse the actual generated remote program on CI, without executing Docker or SSH.
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}`);
    if (operation === "apply-application-containers") { replacement = true; phase = "applied"; return ok(""); }
    if (operation === "restore-previous-containers") { replacement = false; phase = "rolling-back"; return ok(""); }
    if (operation === "record-rollback" || operation === "retire-unapplied-release") { phase = "rolled-back"; return ok(""); }
    if (operation === "verify-recovery-ownership" || operation === "retire-completed-lease") return ok("");
    if (operation === "release-phase") return ok(phase + "\n");
    if (operation === "candidate-image-identity" || operation === "rollback-image-identity") return ok(candidateImage + "\n");
    if (operation === "inspect-containers") return ok([plan.before.containers.anvil, plan.before.containers.backend,
      plan.before.containers.gateway, plan.before.containers.ingress].map(container => {
      const app = ["backend", "gateway"].includes(container.service);
      return JSON.stringify(inspect(replacement && app ? { ...container, imageId: candidateImage } : container));
    }).join("\n"));
    if (operation === "frontend-bindings") return ok(`BACKEND_URL=${plan.before.origins.backend}\nWALLET_RPC_URL=${plan.before.origins.wallet}\nPUBLIC_APP_ORIGIN=${plan.before.origins.app}\n`);
    if (operation === "gateway-bindings") return ok(`VERCEL_OWNER_ID=${VERCEL_TEAM}\nVERCEL_PROJECT_ID=${VERCEL_PROJECT}\nPUBLIC_APP_ORIGIN=${plan.before.origins.app}\nAPP_ENV=stage\nSTAGE_DEPLOYMENT_IDS=${replacement ? "dpl_Previous,dpl_Candidate" : "dpl_Previous"}\n`);
    if (operation === "ingress-bindings") return ok(`STAGING_API_HOST=${new URL(plan.before.origins.backend).hostname}\nSTAGING_RPC_HOST=${new URL(plan.before.origins.wallet).hostname}\n`);
    if (operation === "host-release-identity") return ok(`${plan.before.current}\n${plan.before.binarySha256}  /opt/base-stock/bin/anvil\n`);
    if (operation === "runtime-proof") return ok(JSON.stringify({ runtime: plan.before.runtime,
      health: { status: "ok", catalogProtocolVersion: 1 }, chainId: "0x7a69", walletChainId: "0x7a69", gatewayStatus: 401,
      head: plan.before.head, checkpointHash: plan.before.head.hash }));
    return err({ code: "UNEXPECTED_TEST_OPERATION", operation });
  };
  const transport: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === plan.before.origins.backend + "/api/v1/health") return new Response("", { status: 401 });
    assert.equal(url, plan.before.origins.wallet);
    assert.equal(typeof init?.body, "string");
    if (typeof init?.body !== "string") return new Response("", { status: 400 });
    const body: unknown = JSON.parse(init.body);
    assert.ok(body && typeof body === "object" && "method" in body);
    assert.ok(body.method === "eth_chainId" || body.method === "eth_getBlockByNumber");
    return Response.json({ jsonrpc: "2.0", id: 1, result: body.method === "eth_chainId" ? "0x7a69" : plan.before.head });
  };
  t.mock.method(globalThis, "fetch", transport);
  return { host, plan, commands, state: () => phase };
}

test("actual rollout commands stop the old writers and replace only backend/gateway, never Anvil or Caddy", async t => {
  const fake = adapter(t, "prepared");
  const result = await applyApplication(fake.host, fake.plan, "dpl_Candidate", "dpl_Previous");
  assert.equal(result.kind, "ok");
  const command = fake.commands.find(entry => entry.operation === "apply-application-containers");
  assert.ok(command);
  assert.match(command.body, /stop --timeout 90 gateway backend/);
  assert.match(command.body, /up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend/);
  assert.match(command.body, /up -d --no-deps --no-build --pull never --force-recreate gateway/);
  assert.doesNotMatch(command.body, /(?:up|stop|restart|rm)[^\n]* (?:anvil|caddy)| down |bootstrap|populate|docker build|volume rm/);
  assert.ok(command.body.indexOf("stop --timeout") < command.body.indexOf("up -d"));
  assert.match(command.body, /ENV=STAGING APP_ENV=stage/);
  assert.match(command.body, /dpl_Previous,dpl_Candidate/);
});

test("actual rollback restores pinned previous containers before marking rollback complete", async t => {
  const fake = adapter(t, "applied");
  const result = await restoreApplications(fake.host, fake.plan);
  assert.equal(result.kind, "ok");
  assert.equal(fake.state(), "rolled-back");
  const command = fake.commands.find(entry => entry.operation === "restore-previous-containers");
  assert.ok(command);
  assert.match(command.body, /previous\.compose\.json/);
  assert.match(command.body, /previous\.gateway\.env/);
  assert.match(command.body, /up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend/);
  assert.ok(command.body.indexOf('test "$current"') < command.body.indexOf("stop --timeout"));
  assert.ok(command.body.indexOf("up -d") < command.body.indexOf("current.rollback-"));
  assert.doesNotMatch(command.body, /(?:up|stop|restart|rm)[^\n]* (?:anvil|caddy)| down |bootstrap|populate|volume rm/);
  assert.equal(fake.commands.at(-1)?.operation, "record-rollback");
});

test("a failure before application replacement retires the lease without touching containers", async t => {
  const fake = adapter(t, "preparing");
  assert.equal((await restoreApplications(fake.host, fake.plan)).kind, "ok");
  assert.equal(fake.state(), "rolled-back");
  assert.deepEqual(fake.commands.map(entry => entry.operation), ["release-phase", "retire-unapplied-release"]);
});

test("always recovery retries failed alias restoration after successful host rollback", async t => {
  const fake = adapter(t, "applied");
  let alias = "dpl_Candidate";
  let aliasAttempts = 0;
  const restoreAlias = async () => {
    aliasAttempts++;
    if (aliasAttempts === 1) return err({ code: "VERCEL_TEMPORARILY_UNAVAILABLE" });
    const action = rollbackAction(alias, "dpl_Candidate", "dpl_Previous");
    if (action.kind === "error") return action;
    if (action.value === "restore") alias = "dpl_Previous";
    return ok(undefined);
  };
  const release = await coordinateRelease(async step => {
    if (step === "finalize") return err({ code: "FINALIZATION_FAILED" });
    if (step === "frontend-rollback") return await restoreAlias();
    if (step === "host-rollback") return await restoreApplications(fake.host, fake.plan);
    return ok(undefined);
  });
  assert.deepEqual(release, err({ code: "RELEASE_ROLLBACK_FAILED", operation: "VERCEL_TEMPORARILY_UNAVAILABLE" }));
  assert.equal(fake.state(), "rolled-back");
  assert.equal(alias, "dpl_Candidate");
  assert.equal((await recoverRelease(fake.host, fake.plan, "dpl_Candidate", "dpl_Previous", restoreAlias)).kind, "ok");
  assert.equal(alias, "dpl_Previous");
  assert.equal(aliasAttempts, 2);
  // A later recovery verifies an already-restored alias without recreating apps again.
  assert.equal((await recoverRelease(fake.host, fake.plan, "dpl_Candidate", "dpl_Previous", restoreAlias)).kind, "ok");
  assert.equal(aliasAttempts, 3);
  assert.equal(fake.commands.filter(command => command.operation === "restore-previous-containers").length, 1);
  assert.equal(fake.commands.at(-1)?.operation, "retire-completed-lease");
});

test("rolled-back recovery refuses an unrelated frontend alias handover", async t => {
  const fake = adapter(t, "rolled-back");
  const alias = "dpl_AnotherRelease";
  let attempted = false;
  const result = await recoverRelease(fake.host, fake.plan, "dpl_Candidate", "dpl_Previous", async () => {
    attempted = true;
    const action = rollbackAction(alias, "dpl_Candidate", "dpl_Previous");
    return action.kind === "error" ? action : ok(undefined);
  });
  assert.equal(attempted, true);
  assert.deepEqual(result, err({ code: "STAGING_ALIAS_THIRD_PARTY_HANDOVER" }));
  assert.equal(alias, "dpl_AnotherRelease");
  assert.equal(fake.state(), "rolled-back");
  assert.equal(fake.commands.some(command => command.operation === "retire-completed-lease"), false);
  assert.equal(fake.commands.some(command => command.operation === "restore-previous-containers"), false);
});

test("rolled-back recovery checks host ownership before attempting an alias change", async t => {
  const fake = adapter(t, "rolled-back");
  let aliasAttempted = false;
  const host: Host = async (body, operation, input, timeout) => operation === "verify-recovery-ownership"
    ? err({ code: "HOST_RECOVERY_OWNERSHIP_CHANGED" }) : await fake.host(body, operation, input, timeout);
  const result = await recoverRelease(host, fake.plan, "dpl_Candidate", "dpl_Previous", async () => {
    aliasAttempted = true;
    return ok(undefined);
  });
  assert.deepEqual(result, err({ code: "HOST_RECOVERY_OWNERSHIP_CHANGED" }));
  assert.equal(aliasAttempted, false);
});

test("committed recovery retains the active candidate and only retires credentials", async t => {
  const fake = adapter(t, "committed");
  const result = await recoverRelease(fake.host, fake.plan, "dpl_Candidate", "dpl_Previous", async () => {
    assert.fail("A committed release must not restore the previous alias");
  });
  assert.equal(result.kind, "ok");
  assert.deepEqual(fake.commands.map(command => command.operation), ["release-phase", "retire-completed-lease"]);
});
