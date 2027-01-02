import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fixture, frontendBindings, ingressBindings, ORIGINS, RELEASE, roleBindings } from "./staging-fixture.mjs";
import { APP_ORIGIN, COMPOSE_PROJECT, refusalHint, INGRESS_PORTS, VOLUME_KEYS, volume,
  composeOverride, configPath, configuredOrigins, envLines, parseContainer, parseHandoff, preservedRuntime,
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
  // The running applications must hold the credential of the release that is current.
  assert.equal(parseHandoff({ ...input, before: { ...input.before, credentialRelease: "e".repeat(40) + "-7-1" } }).kind, "error");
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
    (state: ReturnType<typeof fixture>) => { state.before.containers.ingress.configFiles = [`/opt/base-stock/releases/${RELEASE}/deploy/compose.tunnels.yaml`]; },
    // The public application: no direct port, no database, no other mount and no writable credential.
    (state: ReturnType<typeof fixture>) => { state.before.containers.frontend.ports = [{ port: "3000/tcp", hostIp: "127.0.0.1", hostPort: "3000" }]; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.frontend.networks.push("fusion-lightsail_database"); },
    (state: ReturnType<typeof fixture>) => { state.before.containers.frontend.mounts.push(state.before.containers.backend.mounts[1]); },
    (state: ReturnType<typeof fixture>) => { state.before.containers.frontend.mounts[0].writable = true; },
    (state: ReturnType<typeof fixture>) => { state.before.containers.frontend.imageId = "sha256:" + "0".repeat(64); },
    (state: ReturnType<typeof fixture>) => { state.before.containers.frontend.health = "starting"; },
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
  const { ingress, ...others } = fixture().before.containers, private_ = Object.values(others);
  assert.equal(verifyTopology(private_).kind, "error");
  const tunnel = { ...ingress, ports: [], id: "8".repeat(64), service: "wallet-tunnel", imageRef: "cloudflare/cloudflared@sha256:" + "1".repeat(64), mounts: [] };
  assert.deepEqual(verifyTopology([...private_, ingress, tunnel]), { kind: "error", error: { code: "UNREVIEWED_STAGING_CONTAINER" } });
  // A stopped leftover publishes nothing and cannot serve traffic; the cutover removes it.
  assert.equal(verifyTopology([...private_, ingress, { ...tunnel, running: false }]).kind, "ok");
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
  const override = composeOverride(state.before, state.image, RELEASE);
  assert.ok(record(override.services) && record(override.services.anvil) && record(override.services.backend) && record(override.services.reader) && record(override.services.ponder));
  assert.equal(override.services.anvil.image, state.before.containers.anvil.imageId);
  assert.equal(override.services.anvil.pull_policy, "never");
  assert.equal(override.services.backend.image, state.image);
  assert.deepEqual(override.services.backend.environment, { ENV: "STAGING", APP_ENV: "stage", FUSION_RELEASE: RELEASE });
  assert.deepEqual(override.services.frontend, override.services.backend);
  assert.deepEqual(override.services.ponder, { image: state.image, pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } });
  assert.deepEqual(override.services.reader, override.services.ponder);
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

test("host bindings keep the API private and share one release credential", () => {
  const mismatch = { kind: "error", error: { code: "STAGING_BINDINGS_MISMATCH" } };
  assert.deepEqual(stageBindings(frontendBindings, roleBindings, ingressBindings, ORIGINS), { kind: "ok", value: ORIGINS });
  assert.deepEqual(stageBindings({ ...frontendBindings, BACKEND_URL: "https://api-stage.example.com" }, roleBindings, ingressBindings, ORIGINS), mismatch);
  for (const change of [{ APP_ENV: "dev" }, { BACKEND_AUTH_MODE: "none" }, { SERVICE_CREDENTIAL_FILE: "/tmp/other" }, { PUBLIC_APP_ORIGIN: "https://other.example.com" }]) {
    assert.deepEqual(stageBindings({ ...frontendBindings, ...change }, roleBindings, ingressBindings, ORIGINS), mismatch);
    assert.deepEqual(stageBindings(frontendBindings, { ...roleBindings, ...change }, ingressBindings, ORIGINS), mismatch);
  }
  for (const value of ["http://backend.example.com", "https://user:secret@example.com", "https://127.0.0.1", "https://backend.example.com/path", "https://backend.example.com?key=secret", "https://backend.example.com:8443"])
    assert.equal(publicOrigin(value).kind, "error");
});

test("host bindings must match the configured fixed origins, including the hostnames Caddy serves", () => {
  const mismatch = { kind: "error", error: { code: "STAGING_INGRESS_BINDINGS_MISMATCH" } };
  const { STAGING_APP_HOST, STAGING_RPC_HOST } = ingressBindings;
  // A wallet given a temporary tunnel address would lose its network when the tunnel ends.
  assert.deepEqual(stageBindings({ ...frontendBindings, WALLET_RPC_URL: "https://wallet-example.trycloudflare.com" }, roleBindings, ingressBindings, ORIGINS), mismatch);
  for (const ingress of [{ STAGING_APP_HOST, STAGING_RPC_HOST: "rpc.other.example.com" }, { STAGING_APP_HOST: "other.example.com", STAGING_RPC_HOST },
    { STAGING_APP_HOST }, { STAGING_APP_HOST: STAGING_RPC_HOST, STAGING_RPC_HOST: STAGING_APP_HOST }])
    assert.deepEqual(stageBindings(frontendBindings, roleBindings, ingress as Record<string, string>, ORIGINS), mismatch);
});

test("configured origins are the fixed application and a different public HTTPS wallet origin", () => {
  assert.deepEqual(configuredOrigins(ORIGINS.app, ORIGINS.wallet), { kind: "ok", value: ORIGINS });
  for (const [app, wallet] of [[undefined, ORIGINS.wallet], [ORIGINS.app, ""], [ORIGINS.app, ORIGINS.app],
    ["https://other.example.com", ORIGINS.wallet], [ORIGINS.app, "http://rpc-stage.example.com"], [ORIGINS.app + "/", ORIGINS.wallet]])
    assert.deepEqual(configuredOrigins(app, wallet), { kind: "error", error: { code: "STAGING_ORIGINS_NOT_CONFIGURED" } });
});

test("the staging workflow configures the fixed application and rpc-stg origins once, for every job", () => {
  const workflow = readFileSync(".github/workflows/deploy-lightsail.yml", "utf8");
  const top = workflow.slice(workflow.indexOf("\nenv:\n"), workflow.indexOf("\nconcurrency:"));
  const value = (key: string) => [...top.matchAll(new RegExp("^  " + key + ": (\\S+)$", "gm"))].map(match => match[1]);
  assert.deepEqual(value("STAGING_APP_ORIGIN"), [APP_ORIGIN]);
  assert.deepEqual(value("STAGING_WALLET_RPC_ORIGIN"), ["https://rpc-stg.jitterlabs.xyz"]);
  assert.equal(configuredOrigins(value("STAGING_APP_ORIGIN")[0], value("STAGING_WALLET_RPC_ORIGIN")[0]).kind, "ok");
  assert.equal(workflow.match(/STAGING_(?:APP|WALLET_RPC)_ORIGIN:/g)?.length, 2);
  // Staging serves its own application. Vercel only builds previews.
  assert.doesNotMatch(workflow, /trycloudflare|cloudflared|tunnel|vercel/i);
});

test("the release image is built for the staging application, and its gate needs no Vercel access", () => {
  const workflow = readFileSync(".github/workflows/validate.yml", "utf8");
  assert.match(readFileSync("docker/Dockerfile", "utf8"), /^ARG NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN=$/m);
  assert.deepEqual([...workflow.matchAll(/^\s+NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN=(\S+)$/gm)].map(match => match[1]), [APP_ORIGIN]);
  assert.match(workflow, new RegExp(`-rqF ${APP_ORIGIN.replaceAll(".", "\\.")} /app/frontend/\\.next/static$`, "m"));
  assert.doesNotMatch(workflow, /vercel/i);
});

test("env selection rejects duplicate bindings, and Compose paths stay within reviewed releases", () => {
  assert.deepEqual(envLines("APP_ENV=stage\nSTAGING_APP_HOST=\"stage.example.com\"\n", ["APP_ENV", "STAGING_APP_HOST"]),
    { kind: "ok", value: { APP_ENV: "stage", STAGING_APP_HOST: "stage.example.com" } });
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
  assert.equal(releasePath("/opt/base-stock/releases/d1adc1a"), false);
  for (const kind of ["", "anvil-"]) assert.equal(releasePath(`/opt/base-stock/releases/${"4".repeat(40)}-${kind}7-1`), true, kind);
});

test("an unhealthy-stack refusal names the manual recover restart, and only that refusal does", () => {
  const hint = refusalHint({ code: "STAGING_CONTAINERS_UNHEALTHY" });
  assert.equal(hint.kind, "some");
  if (hint.kind !== "some") return;
  const workflow = readFileSync(".github/workflows/staging-anvil.yml", "utf8");
  const name = workflow.match(/^name: (.+)$/m)?.[1];
  assert.ok(name && hint.value.includes(`"${name}"`));
  assert.match(workflow, /upstream\|config\|version\|recover\|compact\|cutover\)/);
  assert.match(hint.value, /reason recover/);
  assert.match(readFileSync("docs/architecture/LIGHTSAIL-DEPLOYMENT.md", "utf8"), /^### Reason `recover`$/m);
  assert.match(hint.value, /LIGHTSAIL-DEPLOYMENT\.md#reason-recover/);
  for (const code of ["STAGING_RUNTIME_NOT_READY", "SHARED_ANVIL_NAMESPACE_REQUIRED", "RELEASE_SOURCE_SHA_MISMATCH"])
    assert.deepEqual(refusalHint({ code }), { kind: "none" });
});
