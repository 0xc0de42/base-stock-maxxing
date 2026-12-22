import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { ORIGINS, fixture } from "../ci/staging-fixture.mjs";
import { parseUpstream, renderAnvilEnv } from "../../scripts/deploy/staging-anvil-env.mjs";
import { RETIRED_TUNNEL_IMAGE, restartDirectory, type RestartReason } from "../../scripts/deploy/staging-anvil-policy.mjs";
import { SOURCE_FILES, restartAnvil, type RestartRequest } from "../../scripts/deploy/staging-anvil.mjs";
import type { Host } from "../../scripts/deploy/staging-host.mjs";
import { COMPOSE_PROJECT, INGRESS_IMAGE, INGRESS_PORTS, VERCEL_PROJECT, VERCEL_TEAM, type Container } from "../../scripts/deploy/staging-policy.mjs";

/** Synthetic key: shaped like an Alchemy key, never a real one. */
const KEY = "restartSentinel0123456789";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function request(reason: RestartReason = "upstream"): RestartRequest {
  const upstream = parseUpstream(`https://base-mainnet.g.alchemy.com/v2/${KEY}`);
  if (upstream.kind === "error") throw new Error("fixture upstream");
  const env = renderAnvilEnv(readFileSync("deploy/env/stage/anvil.env.example", "utf8"), upstream.value);
  if (env.kind === "error") throw new Error("fixture env");
  const sources = Object.fromEntries(SOURCE_FILES.map(file => [file, readFileSync("deploy/" + file, "utf8")]));
  return { context: { reason, sha: "4".repeat(40), transaction: "77-1", sshConfig: "/runner/tmp/ssh_config" }, origins: ORIGINS,
    env: env.value, upstreamDisplay: upstream.value.display, sources: sources as RestartRequest["sources"] };
}

type Overrides = Partial<Record<string, (body: string) => ReturnType<Host> | undefined>>;
type Command = { operation: string; body: string; input?: string };

function fakeHost(t: test.TestContext, overrides: Overrides = {}) {
  const plan = fixture();
  const directory = restartDirectory({ sha: "4".repeat(40), transaction: "77-1" });
  const commands: Command[] = [];
  const output: string[] = [];
  let phase = "absent", stage: "old" | "anvil" | "all" = "old";
  const { anvil, backend, gateway } = plan.before.containers;
  const tunnel = (digit: string): Container => ({ ...gateway, id: digit.repeat(64), service: "tunnel-" + digit, imageRef: RETIRED_TUNNEL_IMAGE, environment: [] });
  const oldContainers: Container[] = [{ ...anvil, ports: [] }, backend, gateway, tunnel("e"), tunnel("9")];
  const files = ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "release.override.json"].map(file => `${directory}/deploy/${file}`);
  const fresh = (container: Container, id: string): Container => ({ ...container, id, configFiles: files, startedAt: "2026-12-22T00:00:00.000000000Z",
    networkMode: container.service === "anvil" ? container.networkMode : "container:" + "1".repeat(64) });
  const newAnvil = { ...fresh(anvil, "1".repeat(64)), ports: INGRESS_PORTS.map(binding => ({ ...binding })) };
  const newContainers = (): Container[] => stage === "anvil" ? [newAnvil] :
    [newAnvil, fresh(backend, "2".repeat(64)), fresh(gateway, "3".repeat(64)), fresh({ ...plan.before.containers.ingress }, "5".repeat(64))];
  const inspect = (container: Container) => JSON.stringify({ ...container, project: COMPOSE_PROJECT, configFiles: container.configFiles.join(","),
    ports: container.ports.map(binding => ({ port: binding.port, binding: { HostIp: binding.hostIp, HostPort: binding.hostPort } })),
    mounts: container.mounts.map(mount => ({ Type: mount.type, Name: mount.name, Destination: mount.destination, RW: mount.writable })) });
  const accounts = Array.from({ length: 20 }, (_, index) => ({ address: "0x" + (index + 1).toString(16).padStart(40, "0"),
    eth: "0xde0b6b3a7640000", usdc: "0x" + (10_000_000).toString(16).padStart(64, "0") }));
  const state = () => JSON.stringify({ chainId: "0x7a69", head: plan.before.head, pinHash: plan.before.runtime.pin.blockHash,
    checkpointHash: plan.before.head.hash, factoryCodeSha256: "6".repeat(64), factoryCodeSize: 100, accounts });
  const host: Host = async (body, operation, input) => {
    commands.push({ operation, body, input });
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}`);
    for (const match of body.matchAll(/printf '%s\\n' '([a-z-]+)' > '[^']*\/phase'/g)) phase = match[1] ?? phase;
    const custom = overrides[operation]?.(body);
    if (custom) return await custom;
    switch (operation) {
      case "host-identity": return ok(`${plan.before.current}\n${"a".repeat(64)}\n${"b".repeat(64)}\n`);
      case "inspect-containers": return ok((stage === "old" ? oldContainers : newContainers()).map(inspect).join("\n"));
      case "running-anvil-binary": return ok("a".repeat(64));
      case "frontend-bindings": return ok(`BACKEND_URL=${ORIGINS.backend}\nWALLET_RPC_URL=${ORIGINS.wallet}\nPUBLIC_APP_ORIGIN=${plan.before.origins.app}\n`);
      case "gateway-bindings": return ok(`VERCEL_OWNER_ID=${VERCEL_TEAM}\nVERCEL_PROJECT_ID=${VERCEL_PROJECT}\nPUBLIC_APP_ORIGIN=${plan.before.origins.app}\nAPP_ENV=stage\nSTAGE_DEPLOYMENT_IDS=dpl_Previous\n`);
      case "ingress-bindings": return ok(`STAGING_API_HOST=${new URL(ORIGINS.backend).hostname}\nSTAGING_RPC_HOST=${new URL(ORIGINS.wallet).hostname}\n`);
      case "runtime-proof": return ok(JSON.stringify({ runtime: plan.before.runtime, health: { status: "ok", catalogProtocolVersion: 1 },
        chainId: "0x7a69", walletChainId: "0x7a69", gatewayStatus: 401, head: plan.before.head, checkpointHash: plan.before.head.hash }));
      case "anvil-state": return ok(state());
      case "backup-space": return ok(`${1024 ** 3} ${10 * 1024 ** 3}\n`);
      case "stop-anvil": return ok("false 0 false\n");
      case "install-anvil-env": return ok(sha256(input ?? "") + "\n");
      case "start-anvil": stage = "anvil"; return ok("");
      case "start-services": stage = "all"; return ok("");
      case "restart-phase": return ok(phase + "\n");
      case "begin-restart": case "upload-compose": case "prepare-restart": case "quiesce-runtime": case "backup-anvil-state":
      case "commit-restart": case "resume-previous-runtime": case "retire-restart": case "mark-restart-failed": return ok("");
      default: return err({ code: "UNEXPECTED_TEST_OPERATION", operation });
    }
  };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === ORIGINS.backend + "/api/v1/health") return new Response("", { status: 401 });
    assert.equal(url, ORIGINS.wallet);
    const body: unknown = JSON.parse(String(init?.body));
    assert.ok(body && typeof body === "object" && "method" in body);
    return Response.json({ jsonrpc: "2.0", id: 1, result: body.method === "eth_chainId" ? "0x7a69" : plan.before.head });
  });
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  const body = (operation: string) => commands.find(command => command.operation === operation)?.body ?? "";
  return { host, commands, output, body, directory, phase: () => phase, operations: () => commands.map(command => command.operation) };
}

test("a cutover restart retires the tunnels, keeps the fork and opens HTTPS only after the chain is verified", async t => {
  const fake = fakeHost(t);
  const result = await restartAnvil(fake.host, request());
  assert.deepEqual(result, ok(undefined));
  assert.equal(fake.phase(), "committed");
  const operations = fake.operations();
  const order = ["begin-restart", "prepare-restart", "quiesce-runtime", "stop-anvil", "backup-anvil-state", "install-anvil-env",
    "start-anvil", "start-services", "commit-restart"];
  assert.deepEqual(operations.filter(operation => order.includes(operation)), order);
  // Nothing mutates before every read-only check passed.
  assert.ok(operations.indexOf("backup-space") < operations.indexOf("begin-restart"));
  const quiesce = fake.body("quiesce-runtime");
  const stops = [..."e9"].map(digit => quiesce.indexOf(`--time 30 '${digit.repeat(64)}'`))
    .concat([quiesce.indexOf(`--time 90 '${"c".repeat(64)}'`), quiesce.indexOf(`--time 90 '${"b".repeat(64)}'`)]);
  assert.ok(stops.every(index => index >= 0) && stops.every((index, position) => position === 0 || index > (stops[position - 1] ?? 0)), quiesce);
  assert.doesNotMatch(quiesce, new RegExp("a".repeat(64)));
  assert.match(fake.body("stop-anvil"), new RegExp(`docker stop --time 120 '${"a".repeat(64)}'`));
  assert.match(fake.body("backup-anvil-state"), /chain\.tar[\s\S]*cache\.tar[\s\S]*SHA256SUMS/);
  // The old containers leave with their namespace; Anvil is recreated alone, then the rest in order.
  const anvil = fake.body("start-anvil");
  for (const id of ["b", "c", "e", "9"].map(digit => digit.repeat(64))) assert.ok(anvil.indexOf(`docker rm '${id}'`) < anvil.indexOf(" up -d "));
  assert.match(anvil, /up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 600 anvil\n/);
  assert.doesNotMatch(anvil, /up -d[^\n]*(?:backend|gateway|caddy)\n/);
  const services = fake.body("start-services");
  const positions = ["backend", "gateway", "caddy"].map(service => services.search(new RegExp(`up -d [^\\n]* ${service}\\n`)));
  assert.ok(positions.every(index => index >= 0) && positions[0]! < positions[1]! && positions[1]! < positions[2]!, services);
  assert.ok(operations.lastIndexOf("anvil-state") < operations.indexOf("start-services"));
  for (const command of fake.commands) assert.doesNotMatch(command.body, / down\b|volume rm|bootstrap|populate|docker build/, command.operation);
  // Every reviewed file comes from the commit; images are the running local ones.
  const uploads = fake.commands.filter(command => command.operation === "upload-compose");
  assert.equal(uploads.length, 5);
  assert.equal(uploads.find(command => command.body.includes("/deploy/Caddyfile"))?.input, readFileSync("deploy/Caddyfile", "utf8"));
  const override: unknown = JSON.parse(uploads.find(command => command.body.includes("release.override.json"))?.input ?? "null");
  assert.deepEqual(override && typeof override === "object" && "services" in override ? override.services : null, {
    anvil: { image: "sha256:" + "f".repeat(64), pull_policy: "never" },
    backend: { image: "sha256:" + "f".repeat(64), pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } },
    gateway: { image: "sha256:" + "f".repeat(64), pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } },
    caddy: { pull_policy: "never" } });
  assert.match(fake.body("prepare-restart"), new RegExp(`docker pull '${INGRESS_IMAGE}'`));
  assert.match(fake.body("begin-restart"), /docker volume inspect 'fusion-lightsail_caddy_data' >\/dev\/null 2>&1 \|\| docker volume create 'fusion-lightsail_caddy_data'/);
  assert.match(fake.body("commit-restart"), new RegExp(`ln -s '${fake.directory}' '/opt/base-stock/current\\.next-77-1'`));
});

test("the archive key reaches the host only on stdin and never appears in commands or logs", async t => {
  const fake = fakeHost(t);
  assert.equal((await restartAnvil(fake.host, request())).kind, "ok");
  for (const command of fake.commands) assert.doesNotMatch(command.body, new RegExp(KEY), command.operation);
  const carriers = fake.commands.filter(command => command.input?.includes(KEY)).map(command => command.operation);
  assert.deepEqual(carriers, ["install-anvil-env"]);
  assert.match(fake.body("install-anvil-env"), /cat > '\/opt\/base-stock\/env\/stage\/anvil\.env\.next'/);
  assert.ok(fake.output.length > 0);
  for (const line of fake.output) assert.doesNotMatch(line, new RegExp(KEY));
  assert.ok(fake.output.some(line => line.includes("https://base-mainnet.g.alchemy.com/v2/<redacted>")));
});

test("a non-graceful Anvil stop restarts the stopped originals in order and releases the lease", async t => {
  const fake = fakeHost(t, { "stop-anvil": () => Promise.resolve(ok("false 137 false\n")) });
  const result = await restartAnvil(fake.host, request());
  assert.deepEqual(result, err({ code: "ANVIL_STOP_NOT_GRACEFUL" }));
  const resume = fake.body("resume-previous-runtime");
  assert.ok(resume, fake.operations().join(","));
  const starts = ["a", "b", "c", "9", "e"].map(digit => resume.indexOf(`docker start '${digit.repeat(64)}'`));
  assert.ok(starts.every((index, position) => index >= 0 && (position === 0 || index > (starts[position - 1] ?? 0))), resume);
  assert.doesNotMatch(resume, /anvil\.env/);
  assert.match(resume, /rm -f '\/opt\/base-stock\/deployment\.active'/);
  assert.equal(fake.operations().includes("install-anvil-env"), false);
  assert.equal(fake.operations().includes("commit-restart"), false);
});

test("a failed env install restores the previous anvil.env before resuming the originals", async t => {
  const fake = fakeHost(t, { "install-anvil-env": () => Promise.resolve(ok("0".repeat(64) + "\n")) });
  const result = await restartAnvil(fake.host, request());
  assert.deepEqual(result, err({ code: "ANVIL_ENV_INSTALL_MISMATCH" }));
  const resume = fake.body("resume-previous-runtime");
  assert.ok(resume.indexOf("/opt/base-stock/backups/anvil-77-1/anvil.env") >= 0);
  assert.ok(resume.indexOf("anvil.env") < resume.indexOf("docker start"));
});

test("a regressed fork after restart is never committed and leaves the lease for an operator", async t => {
  let started = false;
  const fake = fakeHost(t, {
    "start-anvil": () => { started = true; return undefined; },
    "anvil-state": () => started ? Promise.resolve(ok(JSON.stringify({ chainId: "0x7a69", head: { number: "0x2", hash: "0x" + "7".repeat(64) },
      pinHash: fixture().before.runtime.pin.blockHash, checkpointHash: "0x" + "8".repeat(64), factoryCodeSha256: "6".repeat(64), factoryCodeSize: 100,
      accounts: Array.from({ length: 20 }, (_, index) => ({ address: "0x" + (index + 1).toString(16).padStart(40, "0"),
        eth: "0xde0b6b3a7640000", usdc: "0x" + (10_000_000).toString(16).padStart(64, "0") })) }))) : undefined,
  });
  const result = await restartAnvil(fake.host, request());
  assert.deepEqual(result, err({ code: "FORK_HEAD_REGRESSED" }));
  assert.equal(fake.phase(), "failed");
  assert.equal(fake.operations().includes("start-services"), false);
  assert.equal(fake.operations().includes("commit-restart"), false);
  assert.doesNotMatch(fake.body("mark-restart-failed"), /rm -f/);
  assert.ok(fake.output.some(line => line.includes("manual-recovery-required")));
});

test("an unreviewed container or a reason that explains nothing stops the restart before any host mutation", async t => {
  const plan = fixture();
  const sidecar = JSON.stringify({ ...plan.before.containers.gateway, id: "8".repeat(64), service: "sidecar", imageRef: "busybox",
    project: COMPOSE_PROJECT, configFiles: "", ports: [], mounts: [] });
  const fake = fakeHost(t);
  const host: Host = async (body, operation, input, timeout) => {
    const result = await fake.host(body, operation, input, timeout);
    return operation === "inspect-containers" && result.kind === "ok" ? ok(result.value + "\n" + sidecar) : result;
  };
  assert.deepEqual(await restartAnvil(host, request()), err({ code: "UNREVIEWED_STAGING_CONTAINER" }));
  const config = fakeHost(t);
  assert.deepEqual(await restartAnvil(config.host, request("version")), err({ code: "RESTART_REASON_NOT_APPLICABLE" }));
  for (const operations of [fake.operations(), config.operations()])
    assert.deepEqual(operations.filter(operation => !["host-identity", "inspect-containers", "running-anvil-binary", "frontend-bindings",
      "gateway-bindings", "ingress-bindings", "runtime-proof", "anvil-state", "backup-space"].includes(operation)), []);
});
