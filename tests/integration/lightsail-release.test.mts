import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { RELEASE, appConfiguration, fixture, inspected, issuedRelease, observations, settingsAnswers } from "../ci/staging-fixture.mjs";
import { APPLICATIONS, coordinateRelease, type ReleaseStep } from "../../scripts/deploy/staging-policy.mjs";
import { applyApplication, commitRelease, recoverRelease, restoreApplications, verifyRelease, type Host } from "../../scripts/deploy/staging-release.mjs";

const successSteps: ReleaseStep[] = ["prepare", "apply", "verify", "smoke", "commit"];

test("release commits only after the installed candidate is verified", async () => {
  const calls: ReleaseStep[] = [];
  const result = await coordinateRelease(async step => { calls.push(step); return ok(undefined); });
  assert.equal(result.kind, "ok");
  assert.deepEqual(calls, successSteps);
});

for (const failed of successSteps) {
  test(`${failed} failure restores the application containers and reports the original failure`, async () => {
    const calls: ReleaseStep[] = [];
    const result = await coordinateRelease(async step => {
      calls.push(step);
      return step === failed ? err({ code: "INJECTED_FAILURE", operation: step }) : ok(undefined);
    });
    assert.deepEqual(result, err({ code: "INJECTED_FAILURE", operation: failed }));
    assert.deepEqual(calls, [...successSteps.slice(0, successSteps.indexOf(failed) + 1), "host-rollback"]);
  });
}

test("an exception still rolls back, and a failed rollback is reported without private details", async () => {
  const calls: ReleaseStep[] = [];
  const result = await coordinateRelease(async step => {
    calls.push(step);
    if (step === "verify") throw new Error("private provider response");
    return step === "host-rollback" ? err({ code: "ROLLBACK_CONTAINER_OWNERSHIP_CHANGED" }) : ok(undefined);
  });
  assert.equal(calls.at(-1), "host-rollback");
  assert.deepEqual(result, err({ code: "RELEASE_ROLLBACK_FAILED", operation: "ROLLBACK_CONTAINER_OWNERSHIP_CHANGED" }));
  assert.doesNotMatch(JSON.stringify(result), /private provider response/);
});

function adapter(t: test.TestContext, initialPhase: string) {
  const plan = fixture();
  const candidate = `${plan.sourceSha}-${plan.transaction}`;
  const candidateImage = "sha256:" + "9".repeat(64);
  const commands: Array<{ operation: string; body: string }> = [];
  const facts = { phase: initialPhase, credential: initialPhase === "applied" ? candidate : RELEASE, api: "401\n", app: appConfiguration };
  let replacement = initialPhase === "applied";
  const status = observations(plan.before);
  const host: Host = async (body, operation) => {
    commands.push({ body, operation });
    // Parse the actual generated remote program on CI, without executing Docker or SSH.
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}`);
    if (operation === "private-api") return ok(facts.api);
    const setting = settingsAnswers(facts.credential)[operation];
    if (setting !== undefined) return ok(setting);
    switch (operation) {
      case "apply-application-containers": replacement = true; facts.phase = "applied"; facts.credential = issuedRelease(body) ?? ""; return ok("");
      case "restore-previous-containers": replacement = false; facts.phase = "rolling-back"; facts.credential = issuedRelease(body) ?? ""; return ok("");
      case "record-rollback": case "retire-unapplied-release": facts.phase = "rolled-back"; return ok("");
      case "retire-completed-lease": return ok("");
      case "release-phase": return ok(facts.phase + "\n");
      case "candidate-image-identity": case "rollback-image-identity": return ok(candidateImage + "\n");
      case "inspect-containers": return ok(Object.values(plan.before.containers).map(container =>
        inspected(replacement && APPLICATIONS.some(service => service === container.service) ? { ...container, imageId: candidateImage } : container)).join("\n"));
      case "host-release-identity": return ok(`${plan.before.current}\n${plan.before.binarySha256}  /opt/base-stock/bin/anvil\n`);
      case "deployment-runtime": return ok(JSON.stringify(status.runtime));
      case "deployment-health": return ok(JSON.stringify(status.health));
      case "chain-proof": return ok(JSON.stringify(status.chain));
      default: return err({ code: "UNEXPECTED_TEST_OPERATION", operation });
    }
  };
  const transport: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === plan.before.origins.app + "/api/config") return Response.json(facts.app);
    assert.equal(url, plan.before.origins.wallet);
    assert.equal(typeof init?.body, "string");
    if (typeof init?.body !== "string") return new Response("", { status: 400 });
    const body: unknown = JSON.parse(init.body);
    assert.ok(body && typeof body === "object" && "method" in body);
    assert.ok(body.method === "eth_chainId" || body.method === "eth_getBlockByNumber");
    return Response.json({ jsonrpc: "2.0", id: 1, result: body.method === "eth_chainId" ? "0x7a69" : plan.before.head });
  };
  t.mock.method(globalThis, "fetch", transport);
  const body = (operation: string) => commands.find(entry => entry.operation === operation)?.body ?? "";
  return { host, plan, candidate, commands, facts, body, operations: () => commands.map(entry => entry.operation) };
}

test("actual rollout commands stop the old writers and replace only the applications, leaving the fork, PostgreSQL and Caddy running", async t => {
  const fake = adapter(t, "prepared");
  assert.deepEqual(await applyApplication(fake.host, fake.plan), ok(undefined));
  const command = fake.body("apply-application-containers");
  assert.match(command, /stop --timeout 90 frontend backend reader ponder\n/);
  assert.match(command, /run --rm --no-deps -T migrate[\s\S]* 300 ponder\n[\s\S]*run --rm --no-deps -T publish\n[\s\S]* reader\n[\s\S]* 300 backend\n[\s\S]* 300 frontend\n/);
  assert.doesNotMatch(command, /(?:up|stop|restart|rm)[^\n]* (?:anvil|caddy|postgres)| down |bootstrap|populate|docker build|volume rm/);
  assert.ok(command.indexOf("stop --timeout") < command.indexOf("up -d"));
  assert.match(command, /ENV=STAGING APP_ENV=stage/);
  // Both ends of the private API are down while the credential changes hands.
  assert.equal(issuedRelease(command), fake.candidate);
  assert.ok(command.indexOf("stop --timeout") < command.indexOf("openssl rand") && command.indexOf("openssl rand") < command.search(/ 300 backend\n/));
  assert.deepEqual(await verifyRelease(fake.host, fake.plan), ok(undefined));
  assert.ok(fake.operations().includes("private-api"));
});

test("verification refuses a credential issued for another release", async t => {
  const fake = adapter(t, "applied");
  fake.facts.credential = RELEASE;
  assert.deepEqual(await verifyRelease(fake.host, fake.plan), err({ code: "CANDIDATE_CREDENTIAL_MISMATCH" }));
});

test("actual rollback restores pinned previous containers and their credential before marking rollback complete", async t => {
  const fake = adapter(t, "applied");
  assert.deepEqual(await restoreApplications(fake.host, fake.plan), ok(undefined));
  assert.equal(fake.facts.phase, "rolled-back");
  const command = fake.body("restore-previous-containers");
  assert.match(command, /previous\.compose\.json/);
  assert.equal(issuedRelease(command), RELEASE);
  assert.match(command, /up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 frontend\n/);
  assert.ok(command.indexOf('test "$current"') < command.indexOf("stop --timeout"));
  assert.ok(command.indexOf("up -d") < command.indexOf("current.rollback-"));
  assert.doesNotMatch(command, /(?:up|stop|restart|rm)[^\n]* (?:anvil|caddy|postgres)| down |bootstrap|populate|volume rm/);
  assert.equal(fake.operations().at(-1), "record-rollback");
});

test("a rollback that leaves the API open is not recorded as complete", async t => {
  const fake = adapter(t, "applied");
  fake.facts.api = "200\n";
  assert.deepEqual(await restoreApplications(fake.host, fake.plan), err({ code: "SERVICE_API_AUTH_REQUIRED" }));
  assert.equal(fake.operations().includes("record-rollback"), false);
});

test("a failure before application replacement retires the lease without touching containers", async t => {
  const fake = adapter(t, "preparing");
  assert.equal((await restoreApplications(fake.host, fake.plan)).kind, "ok");
  assert.equal(fake.facts.phase, "rolled-back");
  assert.deepEqual(fake.operations(), ["release-phase", "retire-unapplied-release"]);
});

test("recovery completes an interrupted rollback once and then only retires the lease", async t => {
  const fake = adapter(t, "applied");
  assert.deepEqual(await recoverRelease(fake.host, fake.plan), ok(undefined));
  assert.deepEqual(await recoverRelease(fake.host, fake.plan), ok(undefined));
  assert.equal(fake.operations().filter(operation => operation === "restore-previous-containers").length, 1);
  assert.equal(fake.operations().at(-1), "retire-completed-lease");
});

test("a committed release stays deployed whatever the boot unit answers, and only a real takeover is quiet", async t => {
  for (const [answer, state] of [[ok("ready\n"), "ready"], [ok("missing\n"), "missing"], [ok("disabled\n"), "disabled"], [ok("masked\n"), "masked"],
    [ok("inactive\n"), "inactive"], [err({ code: "DEPLOY_COMMAND_FAILED" }), "unknown"]] as const) {
    const fake = adapter(t, "applied"), steps: ReleaseStep[] = [], output: string[] = [];
    const log = t.mock.method(console, "log", (line: string) => { output.push(line); });
    const host: Host = async (body, operation) => {
      if (operation === "arm-boot-unit") { assert.equal(fake.facts.phase, "committed"); return answer; }
      if (operation === "commit-release") { fake.facts.phase = "committed"; return ok(""); }
      return await fake.host(body, operation);
    };
    const result = await coordinateRelease(async step => {
      steps.push(step);
      return step === "commit" ? await commitRelease(host, fake.plan) : ok(undefined);
    });
    log.mock.restore();
    assert.deepEqual(result, ok(undefined), state);
    assert.deepEqual(steps, successSteps, state);
    const warnings = output.filter(line => line.startsWith("::"));
    if (state === "ready") assert.deepEqual(warnings, []);
    else {
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]?.startsWith(`::warning title=Boot unit needs an operator (${state})::`), warnings[0]);
    }
  }
});

test("a release that was not committed never reaches the boot unit", async t => {
  const fake = adapter(t, "applied"), operations: string[] = [];
  const host: Host = async (body, operation) => { operations.push(operation); return operation === "commit-release" ? err({ code: "DEPLOY_COMMAND_FAILED", operation }) : await fake.host(body, operation); };
  assert.equal((await commitRelease(host, fake.plan)).kind, "error");
  assert.deepEqual(operations, ["commit-release"]);
});

test("recovery of a committed release keeps it", async t => {
  const fake = adapter(t, "committed");
  assert.deepEqual(await recoverRelease(fake.host, fake.plan), ok(undefined));
  assert.deepEqual(fake.operations(), ["release-phase", "retire-completed-lease"]);
});
