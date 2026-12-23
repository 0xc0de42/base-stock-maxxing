import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fixture } from "./staging-fixture.mjs";
import { ANVIL_STOP_GRACE_SECONDS, RESTART_PHASES, RETIRED_TUNNEL_IMAGE, START_ORDER, anvilState, backupFits, chainContinues,
  chainPreserved, chainReady, fundedAccounts, planRestart, recoveryFor, restartContext, restartDirectory, restartOverride,
  restartTopology, resumeOrder, runtimePreserved, stopOutcome, stoppedTopology, type AnvilState, type PlanInput, type RestartTopology } from "../../scripts/deploy/staging-anvil-policy.mjs";
import { INGRESS_IMAGE, VOLUMES, releasePath, type Container } from "../../scripts/deploy/staging-policy.mjs";

const code = (result: { kind: string; error?: { code: string } }) => result.kind === "error" ? result.error?.code : "ok";
const SHA = "4".repeat(40);

function dispatch(overrides: Record<string, string | undefined> = {}) {
  return { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/master",
    GITHUB_REPOSITORY: "0xc0de42/base-stock-maxxing", GITHUB_SHA: SHA, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1",
    RUNNER_TEMP: "/runner/tmp", FUSION_SSH_CONFIG: "/runner/tmp/fusion-access-77-1/ssh_config", RESTART_REASON: "upstream", ...overrides };
}

/** The live host before cutover: no Caddy, two Quick Tunnel connectors and no published ports. */
function preCutover(): Container[] {
  const { anvil, backend, gateway } = fixture().before.containers;
  const tunnel = (digit: string): Container => ({ ...gateway, id: digit.repeat(64), service: "tunnel-" + digit, imageRef: RETIRED_TUNNEL_IMAGE,
    imageId: "sha256:" + digit.repeat(64), environment: [], health: null });
  return [{ ...anvil, ports: [] }, backend, gateway, tunnel("e"), tunnel("9")];
}
function postCutover(): Container[] {
  const { anvil, backend, gateway, ingress } = fixture().before.containers;
  return [anvil, backend, gateway, ingress];
}
function topology(containers = preCutover()): RestartTopology {
  const parsed = restartTopology(containers);
  assert.equal(parsed.kind, "ok", code(parsed));
  if (parsed.kind !== "ok") throw new Error("unreachable");
  return parsed.value;
}

function state(overrides: Partial<AnvilState> = {}): AnvilState {
  const runtime = fixture().before.runtime;
  const accounts = Array.from({ length: 20 }, (_, index) => ({ address: "0x" + (index + 1).toString(16).padStart(40, "0"),
    eth: index < 4 ? "0xde0b6b3a7640000" : "0x0", usdc: "0x" + (index < 4 ? 10_000_000 : 0).toString(16).padStart(64, "0") }));
  const parsed = anvilState({ chainId: "0x7a69", head: { number: "0x10", hash: "0x" + "3".repeat(64) }, pinHash: runtime.pin.blockHash,
    checkpointHash: "0x" + "3".repeat(64), factoryCodeSha256: "6".repeat(64), factoryCodeSize: 1234, accounts, ...overrides });
  assert.equal(parsed.kind, "ok");
  if (parsed.kind !== "ok") throw new Error("unreachable");
  return parsed.value;
}

test("only a master workflow dispatch with a reviewed reason may restart Anvil", () => {
  const context = restartContext(dispatch());
  assert.deepEqual(context, { kind: "ok", value: { reason: "upstream", sha: SHA, transaction: "77-1", sshConfig: "/runner/tmp/fusion-access-77-1/ssh_config" } });
  if (context.kind === "ok") assert.equal(releasePath(restartDirectory(context.value)), true);
  for (const [overrides, expected] of [
    [{ GITHUB_EVENT_NAME: "push" }, "MASTER_DISPATCH_REQUIRED"],
    [{ GITHUB_REF: "refs/heads/feat/stg-anvil-lifecycle" }, "MASTER_DISPATCH_REQUIRED"],
    [{ GITHUB_REPOSITORY: "someone/fork" }, "MASTER_DISPATCH_REQUIRED"],
    [{ GITHUB_ACTIONS: undefined }, "MASTER_DISPATCH_REQUIRED"],
    [{ RESTART_REASON: undefined }, "INVALID_RESTART_REASON"],
    [{ RESTART_REASON: "reset" }, "INVALID_RESTART_REASON"],
    [{ RESTART_REASON: "Upstream" }, "INVALID_RESTART_REASON"],
    [{ RESTART_REASON: "recover" }, "ok"],
    [{ GITHUB_SHA: "main" }, "INVALID_RESTART_CONTEXT"],
    [{ GITHUB_RUN_ATTEMPT: "0" }, "INVALID_RESTART_CONTEXT"],
    [{ FUSION_SSH_CONFIG: "/home/runner/.ssh/config" }, "INVALID_RESTART_CONTEXT"],
    [{ FUSION_SSH_CONFIG: "/runner/tmp/../etc/ssh_config" }, "INVALID_RESTART_CONTEXT"],
    [{ RUNNER_TEMP: undefined }, "INVALID_RESTART_CONTEXT"],
  ] as const) assert.equal(code(restartContext(dispatch(overrides))), expected, JSON.stringify(overrides));
});

test("the pre-cutover tunnel topology and the fixed-ingress topology are both restartable", () => {
  const before = topology();
  assert.equal(before.ingress.kind, "none");
  assert.deepEqual(before.retired.map(container => container.id), ["e".repeat(64), "9".repeat(64)]);
  const after = topology(postCutover());
  assert.equal(after.ingress.kind, "some");
  assert.deepEqual(after.retired, []);
  // A stopped leftover connector is still retired; a stopped unknown container is left alone.
  const [anvil, backend, gateway, tunnel] = preCutover();
  assert.ok(anvil && backend && gateway && tunnel);
  const stoppedTunnel = { ...tunnel, running: false, networkMode: "container:" + "0".repeat(64) };
  const stoppedOther = { ...gateway, id: "7".repeat(64), service: "debug", imageRef: "busybox", running: false };
  assert.deepEqual(topology([anvil, backend, gateway, stoppedTunnel, stoppedOther]).retired.map(item => item.id), [tunnel.id]);
});

test("an unexpected or unhealthy runtime is refused before any mutation", () => {
  const [anvil, backend, gateway, tunnel] = preCutover();
  assert.ok(anvil && backend && gateway && tunnel);
  const { ingress } = fixture().before.containers;
  const cases: Array<[Container[], string]> = [
    [[anvil, backend, gateway, { ...tunnel, imageRef: "cloudflare/cloudflared:latest" }], "UNREVIEWED_STAGING_CONTAINER"],
    [[anvil, backend, gateway, { ...gateway, id: "8".repeat(64), service: "sidecar", imageRef: "busybox" }], "UNREVIEWED_STAGING_CONTAINER"],
    [[anvil, backend, backend, gateway], "AMBIGUOUS_STAGING_CONTAINERS"],
    [[anvil, backend, gateway, ingress, { ...ingress, id: "8".repeat(64) }], "AMBIGUOUS_STAGING_CONTAINERS"],
    [[backend, gateway], "AMBIGUOUS_STAGING_CONTAINERS"],
    [[{ ...anvil, health: "starting" }, backend, gateway], "STAGING_CONTAINERS_UNHEALTHY"],
    [[anvil, { ...backend, running: false }, gateway], "STAGING_CONTAINERS_UNHEALTHY"],
    [[anvil, backend, gateway, { ...tunnel, networkMode: "host" }], "SHARED_ANVIL_NAMESPACE_REQUIRED"],
    [[anvil, backend, { ...gateway, networkMode: "bridge" }], "SHARED_ANVIL_NAMESPACE_REQUIRED"],
    [[{ ...anvil, mounts: anvil.mounts.slice(0, 1) }, backend, gateway], "PERSISTENT_VOLUME_MAPPING_CHANGED"],
  ];
  for (const [containers, expected] of cases) assert.equal(code(restartTopology(containers)), expected);
});

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return { reason: "upstream", topology: topology(), hostBinarySha256: "a".repeat(64), anvilBinary: { kind: "running", sha256: "a".repeat(64) },
    currentEnvSha256: "b".repeat(64), nextEnvSha256: "c".repeat(64), ...overrides };
}

/** The pre-cutover topology after an OOM kill: Anvil exited, its dependents still running in the dead namespace. */
function stopped(): RestartTopology {
  const parsed = stoppedTopology(preCutover().map(container => container.service === "anvil" ? { ...container, running: false, health: "unhealthy" } : container));
  assert.equal(parsed.kind, "ok", code(parsed));
  if (parsed.kind !== "ok") throw new Error("unreachable");
  return parsed.value;
}

test("each reason must explain the restart; an Anvil version change needs reason version", () => {
  const newBinary = { hostBinarySha256: "d".repeat(64) }, sameEnv = { nextEnvSha256: "b".repeat(64) };
  const newerApp = topology(preCutover().map(container => container.service === "anvil" ? { ...container, imageId: "sha256:" + "0".repeat(64) } : container));
  const cases: Array<[Partial<PlanInput>, string]> = [
    [{}, "ok"],
    [sameEnv, "RESTART_REASON_NOT_APPLICABLE"],
    [newBinary, "UNREVIEWED_ANVIL_VERSION_CHANGE"],
    [{ reason: "config", ...sameEnv }, "ok"],
    [{ reason: "config", ...newBinary }, "UNREVIEWED_ANVIL_VERSION_CHANGE"],
    [{ reason: "version", ...sameEnv }, "RESTART_REASON_NOT_APPLICABLE"],
    [{ reason: "version", ...sameEnv, ...newBinary }, "ok"],
    [{ reason: "version", ...sameEnv, topology: newerApp }, "ok"],
    [{ currentEnvSha256: "not-a-hash" }, "INVALID_RESTART_IDENTITY"],
    [{ anvilBinary: { kind: "running", sha256: "not-a-hash" } }, "INVALID_RESTART_IDENTITY"],
    // `recover` starts only a stopped Anvil whose host binary is unchanged since its last start.
    [{ reason: "recover", topology: stopped(), anvilBinary: { kind: "stopped", unchangedSinceStart: true } }, "ok"],
    [{ reason: "recover", topology: stopped(), anvilBinary: { kind: "stopped", unchangedSinceStart: true }, ...sameEnv }, "ok"],
    [{ reason: "recover", topology: stopped(), anvilBinary: { kind: "stopped", unchangedSinceStart: false } }, "UNREVIEWED_ANVIL_VERSION_CHANGE"],
    [{ reason: "recover" }, "RESTART_REASON_NOT_APPLICABLE"],
    [{ reason: "config", topology: stopped(), anvilBinary: { kind: "stopped", unchangedSinceStart: true } }, "RESTART_REASON_NOT_APPLICABLE"],
  ];
  for (const [overrides, expected] of cases) assert.equal(code(planRestart(input(overrides))), expected, JSON.stringify(overrides));
  const upgrade = planRestart(input({ reason: "version", topology: newerApp }));
  assert.equal(upgrade.kind, "ok");
  if (upgrade.kind === "ok") {
    assert.equal(upgrade.value.images.anvil, newerApp.backend.imageId);
    assert.deepEqual(upgrade.value.changes, { anvilImage: true, anvilBinary: false, anvilEnv: true });
  }
  // Upstream and config restarts keep the running Anvil image even when a newer application image exists.
  const kept = planRestart(input({ topology: newerApp }));
  if (kept.kind === "ok") assert.equal(kept.value.images.anvil, "sha256:" + "0".repeat(64));
  // A recover restart keeps the stopped Anvil's image and stops the dependents found in the dead namespace.
  const recovered = planRestart(input({ reason: "recover", topology: stopped(), anvilBinary: { kind: "stopped", unchangedSinceStart: true } }));
  assert.equal(recovered.kind, "ok");
  if (recovered.kind === "ok") {
    assert.equal(recovered.value.origin, "anvil-stopped");
    assert.equal(recovered.value.images.anvil, preCutover()[0]?.imageId);
    assert.deepEqual(recovered.value.quiesce.map(step => step.service), ["tunnel-e", "tunnel-9", "gateway", "backend"]);
    assert.equal(recovered.value.remove.includes(recovered.value.anvil.id), false);
  }
});

test("a stopped Anvil is accepted only by the stopped-topology check, with the same shape rules", () => {
  const [anvil, backend, gateway] = preCutover();
  assert.ok(anvil && backend && gateway);
  const down = { ...anvil, running: false, health: "unhealthy" };
  assert.equal(code(restartTopology([down, backend, gateway])), "STAGING_CONTAINERS_UNHEALTHY");
  assert.equal(code(stoppedTopology([anvil, backend, gateway])), "ANVIL_NOT_STOPPED");
  // Dependents may be stopped or still running in the dead namespace; both are replaced.
  assert.equal(code(stoppedTopology([down, { ...backend, running: false, health: null }, gateway])), "ok");
  assert.equal(code(stoppedTopology([down, backend, { ...gateway, networkMode: "bridge" }])), "SHARED_ANVIL_NAMESPACE_REQUIRED");
  assert.equal(code(stoppedTopology([{ ...down, mounts: down.mounts.slice(0, 1) }, backend, gateway])), "PERSISTENT_VOLUME_MAPPING_CHANGED");
  assert.equal(code(stoppedTopology([down, backend, gateway, { ...gateway, id: "8".repeat(64), service: "sidecar", imageRef: "busybox" }])), "UNREVIEWED_STAGING_CONTAINER");
});

test("the plan closes ingress first, then the applications, gives Anvil its 2 minute grace and starts in dependency order", () => {
  const plan = planRestart(input());
  assert.equal(plan.kind, "ok");
  if (plan.kind !== "ok") return;
  assert.deepEqual(plan.value.quiesce.map(step => step.service), ["tunnel-e", "tunnel-9", "gateway", "backend"]);
  assert.equal(plan.value.anvil.graceSeconds, ANVIL_STOP_GRACE_SECONDS);
  assert.match(readFileSync("deploy/compose.yaml", "utf8"), new RegExp(`stop_grace_period: ${ANVIL_STOP_GRACE_SECONDS / 60}m`));
  assert.deepEqual(plan.value.retired, ["e".repeat(64), "9".repeat(64)]);
  // Every old container joined the old Anvil's namespace; all are removed before Anvil is recreated.
  assert.deepEqual(new Set(plan.value.remove), new Set(plan.value.quiesce.map(step => step.id)));
  assert.equal(plan.value.remove.includes(plan.value.anvil.id), false);
  assert.deepEqual(resumeOrder(plan.value).map(step => step.service), ["anvil", "backend", "gateway", "tunnel-9", "tunnel-e"]);
  assert.deepEqual(START_ORDER, ["anvil", "backend", "gateway", "caddy"]);
  const fixed = planRestart(input({ topology: topology(postCutover()) }));
  if (fixed.kind === "ok") assert.deepEqual(fixed.value.quiesce.map(step => step.service), ["caddy", "gateway", "backend"]);
});

test("the restart override pins local images and binds the existing volumes, never a Caddy image", () => {
  const override = restartOverride({ anvil: "sha256:" + "a".repeat(64), backend: "sha256:" + "b".repeat(64), gateway: "sha256:" + "c".repeat(64) });
  assert.deepEqual(override, {
    services: {
      anvil: { image: "sha256:" + "a".repeat(64), pull_policy: "never" },
      backend: { image: "sha256:" + "b".repeat(64), pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } },
      gateway: { image: "sha256:" + "c".repeat(64), pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } },
      caddy: { pull_policy: "never" },
    },
    volumes: { chain: { external: true, name: VOLUMES[0] }, catalog: { external: true, name: VOLUMES[1] },
      cache: { external: true, name: VOLUMES[2] }, caddy_data: { external: true, name: VOLUMES[3] } },
  });
  assert.match(readFileSync("deploy/compose.ingress.yaml", "utf8"), new RegExp(`image: ${INGRESS_IMAGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("probe output is validated: local chain id, hashes and exactly the 20 public accounts", () => {
  const good = state();
  assert.deepEqual(fundedAccounts(good), good.accounts.slice(0, 4).map(item => item.address));
  for (const overrides of [{ chainId: "0x2105" }, { head: { number: "0x010", hash: good.head.hash } }, { pinHash: "0x1234" },
    { accounts: good.accounts.slice(1) }, { factoryCodeSize: -1 }, { factoryCodeSha256: "0x" + "6".repeat(64) }])
    assert.equal(code(anvilState({ ...good, ...overrides })), "ANVIL_STATE_INVALID", JSON.stringify(overrides));
  assert.equal(code(anvilState(null)), "ANVIL_STATE_INVALID");
});

test("a serving chain has the pinned block, the factory and at least one wallet able to launch", () => {
  const runtime = fixture().before.runtime;
  assert.equal(code(chainReady(state(), runtime)), "ok");
  assert.equal(code(chainReady(state({ pinHash: "0x" + "9".repeat(64) }), runtime)), "FORK_PIN_MISMATCH");
  assert.equal(code(chainReady(state({ factoryCodeSize: 0 }), runtime)), "FACTORY_CODE_MISSING");
  const unfunded = state().accounts.map(item => ({ ...item, usdc: "0x" + (4_999_999).toString(16).padStart(64, "0") }));
  assert.equal(code(chainReady(state({ accounts: unfunded }), runtime)), "NO_FUNDED_ACCOUNTS");
  const noGas = state().accounts.map(item => ({ ...item, eth: "0x0" }));
  assert.equal(code(chainReady(state({ accounts: noGas }), runtime)), "NO_FUNDED_ACCOUNTS");
});

test("the restarted chain continues the stopped one: pin, factory, canonical head and unchanged balances", () => {
  const before = state();
  const later = { number: "0x11", hash: "0x" + "4".repeat(64) };
  assert.equal(code(chainPreserved(before, state())), "ok");
  assert.equal(code(chainPreserved(before, state({ head: later }))), "ok");
  const cases: Array<[Partial<AnvilState>, string]> = [
    [{ head: { number: "0xf", hash: "0x" + "4".repeat(64) } }, "FORK_HEAD_REGRESSED"],
    [{ checkpointHash: "0x" + "5".repeat(64) }, "FORK_CHECKPOINT_NOT_CANONICAL"],
    [{ pinHash: "0x" + "9".repeat(64) }, "FORK_PIN_MISMATCH"],
    [{ factoryCodeSha256: "7".repeat(64) }, "FACTORY_CODE_CHANGED"],
    [{ factoryCodeSize: 0 }, "FACTORY_CODE_CHANGED"],
    [{ accounts: before.accounts.map((item, index) => index === 2 ? { ...item, eth: "0x1" } : item) }, "FUNDED_ACCOUNTS_CHANGED"],
    [{ accounts: [...before.accounts].reverse() }, "FUNDED_ACCOUNTS_CHANGED"],
  ];
  for (const [overrides, expected] of cases) assert.equal(code(chainPreserved(before, state(overrides))), expected, JSON.stringify(overrides));
  // While the runtime still served, balances may move; the chain itself must not rewind.
  const spent = state({ head: later, accounts: before.accounts.map((item, index) => index === 0 ? { ...item, eth: "0x1" } : item) });
  assert.equal(code(chainContinues(before, spent)), "ok");
  assert.equal(code(chainContinues(before, state({ checkpointHash: "0x" + "5".repeat(64) }))), "FORK_CHECKPOINT_NOT_CANONICAL");
});

test("the backend must serve the same fork generation after the restart", () => {
  const runtime = fixture().before.runtime;
  assert.equal(code(runtimePreserved(runtime, runtime)), "ok");
  assert.equal(code(runtimePreserved(runtime, { ...runtime, generation: "0".repeat(64) })), "FORK_STATE_CHANGED_DURING_RESTART");
  assert.equal(code(runtimePreserved(runtime, { ...runtime, pin: { ...runtime.pin, blockNumber: 2 } })), "FORK_STATE_CHANGED_DURING_RESTART");
});

test("only a clean SIGTERM exit counts as a graceful Anvil stop", () => {
  for (const output of ["false 0 false", "false 143 false\n"]) assert.equal(code(stopOutcome(output)), "ok");
  for (const output of ["false 137 false", "false 1 false", "false 0 true", "true 0 false"]) assert.equal(code(stopOutcome(output)), "ANVIL_STOP_NOT_GRACEFUL");
  for (const output of ["", "false", "running 0 false"]) assert.equal(code(stopOutcome(output)), "ANVIL_STOP_STATE_INVALID");
});

test("the backup needs room for the chain and cache plus a margin", () => {
  const gib = 1024 ** 3;
  assert.equal(code(backupFits(`${10 * gib} ${13 * gib + 1}\n`)), "ok");
  assert.equal(code(backupFits(`${10 * gib} ${12 * gib}`)), "BACKUP_SPACE_INSUFFICIENT");
  assert.equal(code(backupFits(`0 ${gib - 1}`)), "BACKUP_SPACE_INSUFFICIENT");
  for (const output of ["", "10", "-1 5", "1.5 3", "ten 3"]) assert.equal(code(backupFits(output)), "BACKUP_SIZE_INVALID");
});

test("automatic recovery restarts the stopped originals only until new containers are created", () => {
  const kinds = Object.fromEntries(RESTART_PHASES.map(phase => [phase, recoveryFor(phase, "serving")]));
  assert.deepEqual(kinds, {
    preparing: { kind: "retire" }, prepared: { kind: "retire" },
    stopping: { kind: "resume-previous", restoreEnv: false }, stopped: { kind: "resume-previous", restoreEnv: false },
    "backed-up": { kind: "resume-previous", restoreEnv: false }, configured: { kind: "resume-previous", restoreEnv: true },
    starting: { kind: "manual" }, started: { kind: "manual" }, failed: { kind: "manual" },
    committed: { kind: "none" }, restored: { kind: "none" },
  });
  // From a stopped Anvil nothing was serving: the originals stay stopped, the previous anvil.env comes back.
  const fromStopped = Object.fromEntries(RESTART_PHASES.map(phase => [phase, recoveryFor(phase, "anvil-stopped")]));
  assert.deepEqual(fromStopped, {
    ...kinds,
    stopping: { kind: "leave-stopped", restoreEnv: false }, stopped: { kind: "leave-stopped", restoreEnv: false },
    "backed-up": { kind: "leave-stopped", restoreEnv: false }, configured: { kind: "leave-stopped", restoreEnv: true },
  });
});

function section(workflow: string, start: string, end: string) {
  const from = workflow.indexOf(start);
  return workflow.slice(from, end ? workflow.indexOf(end, from) : undefined);
}

test("the restart workflow is a manual master dispatch serialized with releases", () => {
  const workflow = readFileSync(".github/workflows/staging-anvil.yml", "utf8");
  const release = readFileSync(".github/workflows/deploy-lightsail.yml", "utf8");
  const triggers = section(workflow, "\non:\n", "\npermissions:");
  assert.match(triggers, /^ {2}workflow_dispatch:$/m);
  assert.doesNotMatch(triggers, /push|pull_request|schedule|workflow_call|workflow_run/);
  assert.match(triggers, /reason:\n\s+description: .+\n\s+required: true\n\s+type: choice\n\s+options:\n\s+- upstream\n\s+- config\n\s+- version\n\s+- recover\n/);
  const group = (text: string) => /\nconcurrency:\n {2}group: (\S+)\n {2}cancel-in-progress: false\n/.exec(text)?.[1];
  assert.equal(group(workflow), "fusion-staging-release");
  assert.equal(group(workflow), group(release));
  const origins = (text: string) => [...text.matchAll(/^ {2}(STAGING_(?:BACKEND|WALLET_RPC)_ORIGIN): (\S+)$/gm)].map(match => match.slice(1));
  assert.deepEqual(origins(workflow), origins(release));
  assert.equal(origins(workflow).length, 2);
  // Same OIDC subject as releases: no GitHub environment, exact role and region.
  assert.doesNotMatch(workflow, /^\s+environment:/m);
  assert.match(workflow, /role-to-assume: arn:aws:iam::982030430321:role\/fusion-staging-github-deploy\n/);
  assert.match(workflow, /test "\$GITHUB_REF" = refs\/heads\/master/);
  assert.ok(workflow.indexOf("refs/heads/master") < workflow.indexOf("configure-aws-credentials"));
  assert.match(section(workflow, "Close temporary SSH access", "\n      - "), /if: always\(\)/);
});

test("only the restart step receives the archive key, and releases never touch Anvil's env or lifecycle", () => {
  const workflow = readFileSync(".github/workflows/staging-anvil.yml", "utf8");
  const uses = [...workflow.matchAll(/secrets\.STAGING_BASE_FORK_UPSTREAM_RPC_URL/g)];
  assert.equal(uses.length, 1);
  const step = section(workflow, "- name: Back up, reconfigure, restart and verify Anvil", "\n      - ");
  assert.match(step, /STAGING_BASE_FORK_UPSTREAM_RPC_URL: \$\{\{ secrets\.STAGING_BASE_FORK_UPSTREAM_RPC_URL \}\}/);
  assert.match(step, /staging-anvil\.mts/);
  // The input reaches scripts only as an environment variable, never interpolated into a script body.
  assert.doesNotMatch(workflow.replace(/^\s+RESTART_REASON: \$\{\{ inputs\.reason \}\}$/gm, ""), /inputs\.reason/);
  for (const file of [".github/workflows/deploy-lightsail.yml", "scripts/deploy/staging-release.mts"]) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /STAGING_BASE_FORK_UPSTREAM_RPC_URL|staging-anvil|anvil\.env/, file);
  }
  assert.doesNotMatch(readFileSync(".github/workflows/validate.yml", "utf8"), /STAGING_BASE_FORK_UPSTREAM_RPC_URL/);
});
