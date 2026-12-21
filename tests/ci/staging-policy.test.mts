import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./staging-fixture.mjs";
import { APP_ORIGIN, COMPOSE_PROJECT, VERCEL_PROJECT, VERCEL_TEAM, VOLUMES,
  candidateAllowlist, composeOverride, configPath, envLines, parseHandoff, preservedRuntime,
  publicOrigin, record, releasePath, stageBindings, verifyTopology } from "../../scripts/deploy/staging-policy.mjs";

test("the public handoff round-trips without admitting secret-shaped extra fields", () => {
  const input = fixture();
  const parsed = parseHandoff({ ...input, credential: "secret-sentinel", before: { ...input.before, upstreamRpc: "secret-sentinel" } });
  assert.equal(parsed.kind, "ok");
  if (parsed.kind !== "ok") return;
  assert.deepEqual(parsed.value, input);
  assert.doesNotMatch(JSON.stringify(parsed.value), /secret-sentinel/);
  assert.equal(parsed.value.project, COMPOSE_PROJECT);
});

test("only the exact repository digest and full source revision can cross the handoff", () => {
  const input = fixture();
  for (const image of ["ghcr.io/other/repo@sha256:" + "a".repeat(64), "ghcr.io/0xc0de42/base-stock-maxxing:latest", "fusion:local"])
    assert.equal(parseHandoff({ ...input, image }).kind, "error");
  assert.equal(parseHandoff({ ...input, sourceSha: "1234567" }).kind, "error");
  assert.equal(parseHandoff({ ...input, transaction: "../other-run" }).kind, "error");
  assert.equal(parseHandoff({ ...input, before: { ...input.before, current: "/tmp/unrelated" } }).kind, "error");
});

test("the running topology requires the existing volume names and shared Anvil namespace", () => {
  const state = fixture().before;
  const all = () => [state.containers.anvil, state.containers.backend, state.containers.gateway, ...state.containers.tunnels];
  assert.equal(verifyTopology(all()).kind, "ok");
  state.containers.backend.mounts[1].name = "new-empty-catalog";
  assert.equal(verifyTopology(all()).kind, "error");
  state.containers.backend.mounts[1].name = VOLUMES[1];
  state.containers.gateway.networkMode = "host";
  assert.equal(verifyTopology(all()).kind, "error");
});

test("unexpected ingress, development selectors and unreviewed tunnels stop preflight", () => {
  for (const mutate of [
    (state: ReturnType<typeof fixture>) => { state.before.containers.gateway.publishedPorts = 1; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.backend.environment = ["ENV=DEV", "APP_ENV=dev"]; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.tunnels[0].imageRef = "cloudflare/cloudflared:latest"; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.backend.configFiles = ["/tmp/compose.yaml"]; },
  ]) {
    const state = fixture(); mutate(state);
    assert.equal(parseHandoff(state).kind, "error");
  }
});

test("legacy stage-only containers are accepted for capture but a candidate must forward ENV", () => {
  const plan = fixture();
  plan.before.containers.backend.environment = ["APP_ENV=stage"];
  plan.before.containers.gateway.environment = ["APP_ENV=stage"];
  assert.equal(parseHandoff(plan).kind, "ok");
  const all = [plan.before.containers.anvil, plan.before.containers.backend, plan.before.containers.gateway, ...plan.before.containers.tunnels];
  assert.equal(verifyTopology(all, false).kind, "ok");
  assert.equal(verifyTopology(all, true).kind, "error");
  plan.before.containers.gateway.environment.push("ENV=DEV");
  assert.equal(verifyTopology(all, false).kind, "error");
  plan.before.containers.gateway.environment.push("ENV=STAGING");
  assert.equal(verifyTopology(all, false).kind, "error");
});

test("new application images cannot implicitly upgrade Anvil or create replacement volumes", () => {
  const state = fixture();
  const override = composeOverride(state.before, state.image);
  assert.ok(record(override.services) && record(override.services.anvil) && record(override.services.backend) && record(override.services.gateway));
  assert.equal(override.services.anvil.image, state.before.containers.anvil.imageId);
  assert.equal(override.services.anvil.pull_policy, "never");
  assert.equal(override.services.backend.image, state.image);
  assert.deepEqual(override.services.backend.environment, { ENV: "STAGING", APP_ENV: "stage" });
  assert.deepEqual(override.volumes, { chain: { external: true, name: VOLUMES[0] }, catalog: { external: true, name: VOLUMES[1] }, cache: { external: true, name: VOLUMES[2] } });
});

test("head advancement is allowed but lost history, process restarts and generation changes are not", () => {
  const before = fixture().before;
  const after = fixture().before;
  after.head = { number: "0x11", hash: "0x" + "6".repeat(64) };
  assert.equal(preservedRuntime(before, after, before.head.hash).kind, "ok");
  assert.equal(preservedRuntime(before, after, "0x" + "7".repeat(64)).kind, "error");
  after.containers.tunnels[0].restarts++;
  assert.equal(preservedRuntime(before, after, before.head.hash).kind, "error");
  after.containers.tunnels[0].restarts--;
  after.containers.anvil.startedAt = "2026-12-21T00:01:00Z";
  assert.equal(preservedRuntime(before, after, before.head.hash).kind, "error");
  after.containers.anvil.startedAt = before.containers.anvil.startedAt;
  after.runtime.generation = "8".repeat(64);
  assert.equal(preservedRuntime(before, after, before.head.hash).kind, "error");
});

test("authorization adds exactly the candidate beside the current allowed deployment", () => {
  const before = fixture().before;
  assert.deepEqual(candidateAllowlist(before, "dpl_Candidate", "dpl_Previous"), { kind: "ok", value: ["dpl_Previous", "dpl_Candidate"] });
  assert.equal(candidateAllowlist(before, "dpl_Candidate", "dpl_Unrelated").kind, "error");
  assert.equal(candidateAllowlist(before, "dpl_Previous", "dpl_Previous").kind, "error");
  assert.equal(candidateAllowlist(before, "dpl_Candidate,evil", "dpl_Previous").kind, "error");
});

test("host bindings are strict origins with exact project, team and stable app identity", () => {
  const frontend = { BACKEND_URL: "https://backend.example.com", WALLET_RPC_URL: "https://wallet.example.com", PUBLIC_APP_ORIGIN: APP_ORIGIN };
  const gateway = { PUBLIC_APP_ORIGIN: APP_ORIGIN, VERCEL_OWNER_ID: VERCEL_TEAM, VERCEL_PROJECT_ID: VERCEL_PROJECT, APP_ENV: "stage", STAGE_DEPLOYMENT_IDS: "dpl_Previous" };
  assert.equal(stageBindings(frontend, gateway).kind, "ok");
  assert.equal(stageBindings({ ...frontend, BACKEND_URL: frontend.WALLET_RPC_URL }, gateway).kind, "error");
  assert.equal(stageBindings(frontend, { ...gateway, VERCEL_OWNER_ID: "team_Other" }).kind, "error");
  for (const value of ["http://backend.example.com", "https://user:secret@example.com", "https://127.0.0.1", "https://backend.example.com/path", "https://backend.example.com?key=secret", "https://backend.example.com:8443"])
    assert.equal(publicOrigin(value).kind, "error");
});

test("env selection rejects duplicate bindings, and Compose paths stay within reviewed releases", () => {
  assert.deepEqual(envLines("APP_ENV=stage\nSTAGE_DEPLOYMENT_IDS=\"dpl_Previous\"\n", ["APP_ENV", "STAGE_DEPLOYMENT_IDS"]),
    { kind: "ok", value: { APP_ENV: "stage", STAGE_DEPLOYMENT_IDS: "dpl_Previous" } });
  assert.equal(envLines("APP_ENV=stage\nAPP_ENV=dev\n", ["APP_ENV"]).kind, "error");
  assert.equal(envLines("SECRET=private\n", ["APP_ENV"]).kind, "error");
  assert.equal(configPath("/opt/base-stock/releases/abcd/candidate.compose.json"), true);
  assert.equal(configPath("/opt/base-stock/releases/abcd/previous.compose.json"), true);
  assert.equal(configPath("/opt/base-stock/releases/../env/stage/backend.env"), false);
  assert.equal(configPath("/opt/base-stock/releases/../deploy/compose.yaml"), false);
  assert.equal(configPath("/opt/base-stock/releases/./deploy/compose.yaml"), false);
  assert.equal(releasePath("/opt/base-stock/releases/.."), false);
  assert.equal(releasePath("/opt/base-stock/releases/."), false);
  assert.equal(releasePath("/opt/base-stock/releases/d1adc1a"), true);
});
