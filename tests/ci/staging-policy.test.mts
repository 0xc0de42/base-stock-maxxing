import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fixture, ORIGINS } from "./staging-fixture.mjs";
import { APP_ORIGIN, COMPOSE_PROJECT, refusalHint, INGRESS_PORTS, VERCEL_PROJECT, VERCEL_TEAM, VOLUME_KEYS, volume, PREVIEW_FILE,
  candidateAllowlist, composeOverride, configPath, configuredOrigins, envLines, parseContainer, parseHandoff, preservedRuntime,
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
  for (const image of ["ghcr.io/0xc0de42/base-stock-maxxing@sha256:" + "a".repeat(64), "ghcr.io/other/repo@sha256:" + "a".repeat(64), "ghcr.io/investifi/base-stock-maxxing:latest", "fusion:local"])
    assert.equal(parseHandoff({ ...input, image }).kind, "error");
  assert.equal(parseHandoff({ ...input, sourceSha: "1234567" }).kind, "error");
  assert.equal(parseHandoff({ ...input, transaction: "../other-run" }).kind, "error");
  assert.equal(parseHandoff({ ...input, before: { ...input.before, current: "/tmp/unrelated" } }).kind, "error");
});

test("the running topology requires private volume names and isolated API networks", () => {
  const state = fixture().before;
  const all = () => Object.values(state.containers);
  assert.equal(verifyTopology(all()).kind, "ok");
  state.containers.backend.mounts[1].name = "new-empty-identity";
  assert.equal(verifyTopology(all()).kind, "error");
  state.containers.backend.mounts[1].name = volume("identity");
  state.containers.backend.networkMode = "container:" + state.containers.anvil.id;
  assert.equal(verifyTopology(all()).kind, "error");
  state.containers.backend.networkMode = "fusion-lightsail_api";
  state.containers.backend.networks.push("fusion-lightsail_wallet");
  assert.equal(verifyTopology(all()).kind, "error");
});

test("unexpected ingress, development selectors and unreviewed Caddy stop preflight", () => {
  const walletPort = { port: "8546/tcp", hostIp: "", hostPort: "8546" };
  for (const mutate of [
    (state: ReturnType<typeof fixture>) => { state.before.containers.reader.ports = [walletPort]; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.anvil.ports = [...INGRESS_PORTS]; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.anvil.ports.push({ port: "8545/tcp", hostIp: "", hostPort: "8545" }); },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.ports = [{ port: "443/tcp", hostIp: "127.0.0.1", hostPort: "443" }, INGRESS_PORTS[1]]; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.ports = []; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.backend.environment = ["ENV=DEV", "APP_ENV=dev"]; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.imageRef = "caddy:2"; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.running = false; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.networkMode = "host"; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.mounts[1].name = "fusion-lightsail_new_caddy_data"; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.configFiles = ["/opt/base-stock/releases/d1adc1a/deploy/compose.tunnels.yaml"]; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.ponder.health = "starting"; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.reader.running = false; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.postgres.imageRef = "postgres:latest"; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.backend.mounts.push(state.before.containers.anvil.mounts[0]); },
    (state: ReturnType<typeof fixture>) => { state.before.containers.backend.mounts[5].writable = true; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.reader.networkMode = "host"; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.backend.configFiles = ["/tmp/compose.yaml"]; },
  ]) {
    const state = fixture(); mutate(state);
    assert.equal(parseHandoff(state).kind, "error");
  }
});

test("a missing Caddy or a leftover Quick Tunnel connector is unreviewed ingress", () => {
  const { anvil, backend, reader, ponder, postgres, ingress } = fixture().before.containers;
  assert.equal(verifyTopology([anvil, backend, reader, ponder, postgres]).kind, "error");
  const tunnel = { ...ingress, ports: [], id: "8".repeat(64), service: "wallet-tunnel", imageRef: "cloudflare/cloudflared@sha256:" + "1".repeat(64), mounts: [] };
  assert.deepEqual(verifyTopology([anvil, backend, reader, ponder, postgres, ingress, tunnel]), { kind: "error", error: { code: "UNREVIEWED_STAGING_CONTAINER" } });
  // A stopped leftover publishes nothing and cannot serve traffic; the cutover removes it.
  assert.equal(verifyTopology([anvil, backend, reader, ponder, postgres, ingress, { ...tunnel, running: false }]).kind, "ok");
});

test("Docker port bindings are normalized in a stable order, and malformed bindings are rejected", () => {
  const inspected = { ...fixture().before.containers.anvil, project: COMPOSE_PROJECT, configFiles: "/opt/base-stock/current/deploy/compose.yaml", mounts: [],
    ports: [{ port: "80/tcp", binding: { HostIp: "0.0.0.0", HostPort: "80" } }, { port: "443/tcp", binding: { HostIp: "", HostPort: "443" } }, null] };
  const parsed = parseContainer(inspected);
  assert.equal(parsed.kind, "ok");
  if (parsed.kind === "ok") assert.deepEqual(parsed.value.ports, INGRESS_PORTS);
  assert.equal(parseContainer({ ...inspected, ports: [{ port: "80/tcp", binding: { HostPort: 80 } }] }).kind, "error");
  assert.equal(parseContainer({ ...inspected, ports: 2 }).kind, "error");
});

test("incomplete or conflicting staging selectors cannot pass a release handoff", () => {
  for (const environment of [["APP_ENV=stage"], ["APP_ENV=stage", "ENV=DEV"], ["APP_ENV=stage", "ENV=DEV", "ENV=STAGING"]]) {
    const plan = fixture();
    plan.before.containers.reader.environment = environment;
    assert.equal(parseHandoff(plan).kind, "error");
  }
});

test("new application images cannot implicitly upgrade Anvil or create replacement volumes", () => {
  const state = fixture();
  const override = composeOverride(state.before, state.image);
  assert.ok(record(override.services) && record(override.services.anvil) && record(override.services.backend) && record(override.services.reader) && record(override.services.ponder));
  assert.equal(override.services.anvil.image, state.before.containers.anvil.imageId);
  assert.equal(override.services.anvil.pull_policy, "never");
  assert.equal(override.services.backend.image, state.image);
  assert.deepEqual(override.services.backend.environment, { ENV: "STAGING", APP_ENV: "stage" });
  assert.deepEqual(override.services.ponder, override.services.backend);
  assert.deepEqual(override.services.reader, override.services.backend);
  assert.deepEqual(override.volumes, Object.fromEntries(VOLUME_KEYS.map(key => [key, { external: true, name: volume(key) }])));
  assert.equal(Object.hasOwn(override.services, "caddy"), false);
});

test("head advancement is allowed but lost history, process restarts and generation changes are not", () => {
  const before = fixture().before;
  const after = fixture().before;
  after.head = { number: "0x11", hash: "0x" + "6".repeat(64) };
  assert.equal(preservedRuntime(before, after, before.head.hash).kind, "ok");
  assert.equal(preservedRuntime(before, after, "0x" + "7".repeat(64)).kind, "error");
  after.containers.ingress.restarts++;
  assert.equal(preservedRuntime(before, after, before.head.hash).kind, "error");
  after.containers.ingress.restarts--;
  after.containers.ingress.id = "e".repeat(64);
  assert.equal(preservedRuntime(before, after, before.head.hash).kind, "error");
  after.containers.ingress.id = before.containers.ingress.id;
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
  const frontend = { BACKEND_URL: ORIGINS.backend, WALLET_RPC_URL: ORIGINS.wallet, PUBLIC_APP_ORIGIN: APP_ORIGIN };
  const api = { PUBLIC_APP_ORIGIN: APP_ORIGIN, VERCEL_OWNER_ID: VERCEL_TEAM, VERCEL_PROJECT_ID: VERCEL_PROJECT, APP_ENV: "stage", STAGE_DEPLOYMENT_IDS_FILE: PREVIEW_FILE, BACKEND_AUTH_MODE: "oidc", deployments: "dpl_Previous" };
  const ingress = { STAGING_API_HOST: "api-stage.example.com", STAGING_RPC_HOST: "rpc-stage.example.com" };
  assert.equal(stageBindings(frontend, api, ingress, ORIGINS).kind, "ok");
  assert.equal(stageBindings({ ...frontend, BACKEND_URL: frontend.WALLET_RPC_URL }, api, ingress, ORIGINS).kind, "error");
  assert.equal(stageBindings(frontend, { ...api, VERCEL_OWNER_ID: "team_Other" }, ingress, ORIGINS).kind, "error");
  for (const deployments of ["dpl_Bad,dpl_Bad", "", "dpl_A\ndpl_B", "dpl_A, dpl_B"])
    assert.equal(stageBindings(frontend, { ...api, deployments }, ingress, ORIGINS).kind, "error");
  assert.equal(stageBindings(frontend, { ...api, STAGE_DEPLOYMENT_IDS_FILE: "/tmp/other" }, ingress, ORIGINS).kind, "error");
  for (const value of ["http://backend.example.com", "https://user:secret@example.com", "https://127.0.0.1", "https://backend.example.com/path", "https://backend.example.com?key=secret", "https://backend.example.com:8443"])
    assert.equal(publicOrigin(value).kind, "error");
});

test("host bindings must match the configured fixed origins, including the hostnames Caddy serves", () => {
  const frontend = { BACKEND_URL: ORIGINS.backend, WALLET_RPC_URL: ORIGINS.wallet, PUBLIC_APP_ORIGIN: APP_ORIGIN };
  const api = { PUBLIC_APP_ORIGIN: APP_ORIGIN, VERCEL_OWNER_ID: VERCEL_TEAM, VERCEL_PROJECT_ID: VERCEL_PROJECT, APP_ENV: "stage", STAGE_DEPLOYMENT_IDS_FILE: PREVIEW_FILE, BACKEND_AUTH_MODE: "oidc", deployments: "dpl_Previous" };
  const ingress = { STAGING_API_HOST: "api-stage.example.com", STAGING_RPC_HOST: "rpc-stage.example.com" };
  const mismatch = { kind: "error", error: { code: "STAGING_INGRESS_BINDINGS_MISMATCH" } };
  // A host still pointing at a temporary tunnel address cannot feed the frontend build.
  assert.deepEqual(stageBindings({ ...frontend, WALLET_RPC_URL: "https://wallet-example.trycloudflare.com" }, api, ingress, ORIGINS), mismatch);
  assert.deepEqual(stageBindings({ ...frontend, BACKEND_URL: "https://other.example.com" }, api, ingress, ORIGINS), mismatch);
  assert.deepEqual(stageBindings(frontend, api, { ...ingress, STAGING_RPC_HOST: "rpc.other.example.com" }, ORIGINS), mismatch);
  assert.deepEqual(stageBindings(frontend, api, { STAGING_API_HOST: ingress.STAGING_API_HOST }, ORIGINS), mismatch);
  assert.deepEqual(stageBindings(frontend, api, { STAGING_API_HOST: ingress.STAGING_RPC_HOST, STAGING_RPC_HOST: ingress.STAGING_API_HOST }, ORIGINS), mismatch);
});

test("configured origins must be three distinct public HTTPS origins", () => {
  assert.deepEqual(configuredOrigins(ORIGINS.backend, ORIGINS.wallet), { kind: "ok", value: ORIGINS });
  for (const [backend, wallet] of [[undefined, ORIGINS.wallet], [ORIGINS.backend, ""], [ORIGINS.backend, ORIGINS.backend],
    [APP_ORIGIN, ORIGINS.wallet], ["http://api-stage.example.com", ORIGINS.wallet], [ORIGINS.backend + "/", ORIGINS.wallet]])
    assert.deepEqual(configuredOrigins(backend, wallet), { kind: "error", error: { code: "STAGING_ORIGINS_NOT_CONFIGURED" } });
});

test("the staging workflow configures the fixed api-stg and rpc-stg origins once, for every job", () => {
  const workflow = readFileSync(".github/workflows/deploy-lightsail.yml", "utf8");
  const top = workflow.slice(workflow.indexOf("\nenv:\n"), workflow.indexOf("\nconcurrency:"));
  const value = (key: string) => [...top.matchAll(new RegExp("^  " + key + ": (\\S+)$", "gm"))].map(match => match[1]);
  assert.deepEqual(value("STAGING_BACKEND_ORIGIN"), ["https://api-stg.jitterlabs.xyz"]);
  assert.deepEqual(value("STAGING_WALLET_RPC_ORIGIN"), ["https://rpc-stg.jitterlabs.xyz"]);
  assert.equal(configuredOrigins(value("STAGING_BACKEND_ORIGIN")[0], value("STAGING_WALLET_RPC_ORIGIN")[0]).kind, "ok");
  assert.equal(workflow.match(/STAGING_(?:BACKEND|WALLET_RPC)_ORIGIN:/g)?.length, 2);
  assert.doesNotMatch(workflow, /trycloudflare|cloudflared|tunnel/i);
});

test("env selection rejects duplicate bindings, and Compose paths stay within reviewed releases", () => {
  assert.deepEqual(envLines("APP_ENV=stage\nSTAGE_DEPLOYMENT_IDS=\"dpl_Previous\"\n", ["APP_ENV", "STAGE_DEPLOYMENT_IDS"]),
    { kind: "ok", value: { APP_ENV: "stage", STAGE_DEPLOYMENT_IDS: "dpl_Previous" } });
  assert.equal(envLines("APP_ENV=stage\nAPP_ENV=dev\n", ["APP_ENV"]).kind, "error");
  assert.equal(envLines("SECRET=private\n", ["APP_ENV"]).kind, "error");
  assert.equal(configPath("/opt/base-stock/releases/abcd/candidate.compose.json"), true);
  assert.equal(configPath("/opt/base-stock/releases/abcd/previous.compose.json"), true);
  assert.equal(configPath("/opt/base-stock/releases/abcd/deploy/compose.ingress.yaml"), true);
  assert.equal(configPath("/opt/base-stock/releases/abcd/deploy/compose.tunnels.yaml"), false);
  assert.equal(configPath("/opt/base-stock/releases/../env/stage/backend.env"), false);
  assert.equal(configPath("/opt/base-stock/releases/../deploy/compose.yaml"), false);
  assert.equal(configPath("/opt/base-stock/releases/./deploy/compose.yaml"), false);
  assert.equal(releasePath("/opt/base-stock/releases/.."), false);
  assert.equal(releasePath("/opt/base-stock/releases/."), false);
  assert.equal(releasePath("/opt/base-stock/releases/d1adc1a"), true);
});

test("an unhealthy-stack refusal names the manual recover restart, and only that refusal does", () => {
  const hint = refusalHint({ code: "STAGING_CONTAINERS_UNHEALTHY" });
  assert.equal(hint.kind, "some");
  if (hint.kind !== "some") return;
  const workflow = readFileSync(".github/workflows/staging-anvil.yml", "utf8");
  const name = workflow.match(/^name: (.+)$/m)?.[1];
  assert.ok(name && hint.value.includes(`"${name}"`));
  assert.match(workflow, /upstream\|config\|version\|recover\|cutover\)/);
  assert.match(hint.value, /reason recover/);
  assert.match(readFileSync("docs/architecture/LIGHTSAIL-DEPLOYMENT.md", "utf8"), /^### Reason `recover`$/m);
  assert.match(hint.value, /LIGHTSAIL-DEPLOYMENT\.md#reason-recover/);
  for (const code of ["STAGING_RUNTIME_NOT_READY", "SHARED_ANVIL_NAMESPACE_REQUIRED", "RELEASE_SOURCE_SHA_MISMATCH"])
    assert.deepEqual(refusalHint({ code }), { kind: "none" });
});
