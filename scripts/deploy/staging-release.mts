#!/usr/bin/env node
/** Runner-side staging coordinator. Host commands only pull/run containers and
 * inspect the persistent runtime; they never build, test or initialize a fork. */
import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { APP_ORIGIN, COMPOSE_PROJECT, HOST_ROOT, VOLUMES,
  candidateAllowlist, composeOverride, configuredOrigins, coordinateRelease, envLines, imageDigest, imageId,
  parseContainer, parseHandoff, preservedRuntime, record, releasePath, revision, runtimeProof,
  shellQuote as q, stageBindings, transactionId, verifyTopology,
  type Container, type DeployError, type Handoff, type RuntimeProof, type Snapshot, type StagingOrigins } from "./staging-policy.mjs";

type CommandResult = Result<string, DeployError>;
export type Host = (body: string, operation: string, input?: string, timeout?: number) => Promise<CommandResult>;
const ROOT_ENV = `${HOST_ROOT}/env/stage`;
const ACTIVE = `${HOST_ROOT}/deployment.active`;
const cancellation = new AbortController();
const activeChildren = new Set<() => void>();
const cancelRelease = () => { cancellation.abort(); for (const terminate of activeChildren) terminate(); };
const inspectFormat = '{"id":{{json .Id}},"imageId":{{json .Image}},"imageRef":{{json .Config.Image}},' +
  '"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},' +
  '"running":{{json .State.Running}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}},' +
  '"startedAt":{{json .State.StartedAt}},"restarts":{{json .RestartCount}},"networkMode":{{json .HostConfig.NetworkMode}},' +
  // Binding objects, not their fields: newer Docker renders an unset HostIP field as "invalid IP".
  '"ports":[{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{"port":{{json $p}},"binding":{{json .}}},{{end}}{{end}}null],' +
  '"configFiles":{{json (index .Config.Labels "com.docker.compose.project.config_files")}},' +
  '"environment":[{{range .Config.Env}}{{if or (eq . "ENV=STAGING") (eq . "ENV=DEV") (eq . "ENV=PROD") (eq . "APP_ENV=stage") (eq . "APP_ENV=dev") (eq . "APP_ENV=prod")}}{{json .}},{{end}}{{end}}null],' +
  '"mounts":{{json .Mounts}}}';

/** Capture privately: subprocess exceptions and stderr can contain credentials. */
async function command(program: string, args: string[], operation: string, input?: string, timeout = 45_000,
  environment: NodeJS.ProcessEnv = process.env): Promise<CommandResult> {
  if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED", operation });
  return new Promise(resolve => {
    let finished = false, output = "", size = 0, failed = false;
    const child = spawn(program, args, { env: environment, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const stop = (signal: NodeJS.Signals = "SIGKILL") => { if (child.pid) { try { process.kill(-child.pid, signal); } catch { /* Already exited. */ } } };
    let forced: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      if (finished || forced !== undefined) return;
      failed = true;
      // Give nested provider helpers time to terminate their own detached groups.
      stop("SIGTERM");
      forced = setTimeout(() => stop(), 2000);
    };
    activeChildren.add(terminate);
    const finish = (result: CommandResult) => {
      if (finished) return; finished = true; clearTimeout(timer); if (forced) clearTimeout(forced);
      activeChildren.delete(terminate); stop(); resolve(result);
    };
    const timer = setTimeout(terminate, timeout);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { size += Buffer.byteLength(chunk); if (size > 8 * 1024 * 1024) terminate(); else output += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 8 * 1024 * 1024) terminate(); });
    child.once("error", () => finish(err({ code: "DEPLOY_COMMAND_FAILED", operation })));
    child.once("close", code => finish(!failed && code === 0 ? ok(output) : err({ code: "DEPLOY_COMMAND_FAILED", operation })));
    child.stdin.on("error", () => { /* The exit status handles an early remote exit. */ });
    child.stdin.end(input);
  });
}

function hostAdapter(config: string): Host {
  return (body, operation, input, timeout = 90_000) => command("ssh", ["-F", config, "fusion-staging",
    "sudo -n bash -c " + q("set -euo pipefail\numask 077\nexport ENV=STAGING APP_ENV=stage\nunset COMPOSE_FILE COMPOSE_PROFILES\n" + body)], operation, input, timeout);
}
const lock = (body: string) => `exec 9>${q(HOST_ROOT + "/deployment.lock")}\nflock -w 660 9\n${body}`;
const ownerGuard = (plan: Handoff) => `test "$(cat ${q(ACTIVE)})" = ${q(plan.transaction)}\n`;
const releaseDirectory = (plan: Handoff) => `${HOST_ROOT}/releases/${plan.sourceSha}-${plan.transaction}`;
const compose = (files: string[], image: string) => `env ENV=STAGING APP_ENV=stage SPLIT_IMAGE=${q(image)} docker compose --project-name ${q(COMPOSE_PROJECT)} --env-file ${q(ROOT_ENV + "/compose.env")} ${files.map(file => "-f " + q(file)).join(" ")}`;
/** Every release renders the same file set, so Anvil's and Caddy's Compose configuration hash stays stable. */
const sourceFiles = (plan: Handoff) => ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "release.override.json"].map(file => `${releaseDirectory(plan)}/deploy/${file}`);
const deployedCompose = (plan: Handoff) => compose([releaseDirectory(plan) + "/candidate.compose.json"], plan.image);

async function jsonCommand(host: Host, body: string, operation: string): Promise<Result<unknown, DeployError>> {
  const result = await host(body, operation);
  if (result.kind === "error") return result;
  try { const value: unknown = JSON.parse(result.value); return ok(value); }
  catch { return err({ code: "HOST_RESPONSE_INVALID", operation }); }
}

async function containers(host: Host): Promise<Result<Container[], DeployError>> {
  const result = await host(`ids=$(docker container ls --all --quiet --no-trunc --filter ${q("label=com.docker.compose.project=" + COMPOSE_PROJECT)})\n` +
    `test -n "$ids"\nwhile IFS= read -r id; do docker inspect --format ${q(inspectFormat)} "$id"; done <<< "$ids"`, "inspect-containers");
  if (result.kind === "error") return result;
  const parsed: Container[] = [];
  try {
    for (const line of result.value.trim().split("\n")) {
      const raw: unknown = JSON.parse(line);
      if (record(raw) && !raw.running && (raw.service === "bootstrap" || raw.service === "populate")) continue;
      const current = parseContainer(raw);
      if (current.kind === "error") return current;
      parsed.push(current.value);
    }
    return ok(parsed);
  } catch { return err({ code: "CONTAINER_INSPECTION_INVALID" }); }
}

/** Only read-only RPC methods and local readiness endpoints occur here. */
function probeSource(checkpoint?: string): string {
  return `const get = async (url, init) => { const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('probe'); return r.json(); };
const rpc = async (port, method, params) => { const x = await get('http://127.0.0.1:' + port, { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({jsonrpc:'2.0',id:1,method,params}) }); if (x.error || x.id !== 1) throw new Error('probe'); return x.result; };
(async () => { try {
 const runtime = await get('http://127.0.0.1:3001/api/v1/runtime');
 const health = await get('http://127.0.0.1:3001/api/v1/health');
 const chainId = await rpc(8545,'eth_chainId',[]);
 const walletChainId = await rpc(8546,'eth_chainId',[]);
 const head = await rpc(8545,'eth_getBlockByNumber',['latest',false]);
 const checkpoint = await rpc(8545,'eth_getBlockByNumber',[${JSON.stringify(checkpoint ?? "latest")},false]);
 const gateway = await fetch('http://127.0.0.1:8080/api/v1/health',{redirect:'error',signal:AbortSignal.timeout(15000)});
 console.log(JSON.stringify({runtime,health,chainId,walletChainId,head:{number:head.number,hash:head.hash},checkpointHash:checkpoint.hash,gatewayStatus:gateway.status}));
} catch { process.exitCode = 1; } })();`;
}

async function proof(host: Host, anvil: string, checkpoint?: string): Promise<Result<RuntimeProof, DeployError>> {
  const raw = await jsonCommand(host, `docker exec ${q(anvil)} node --input-type=commonjs -e ${q(probeSource(checkpoint))}`, "runtime-proof");
  return raw.kind === "error" ? raw : runtimeProof(raw.value);
}

async function bindings(host: Host, expected: StagingOrigins): Promise<Result<Pick<Snapshot, "origins" | "authorizedDeployments">, DeployError>> {
  const frontendKeys = ["BACKEND_URL", "WALLET_RPC_URL", "PUBLIC_APP_ORIGIN"];
  const gatewayKeys = ["VERCEL_OWNER_ID", "VERCEL_PROJECT_ID", "STAGE_DEPLOYMENT_IDS", "PUBLIC_APP_ORIGIN", "APP_ENV"];
  const ingressKeys = ["STAGING_API_HOST", "STAGING_RPC_HOST"];
  const selected = (keys: string[]) => keys.map(key => `$1==${JSON.stringify(key)}`).join(" || ");
  const frontend = await host(`awk -F= ${q(selected(frontendKeys) + " {print}")} ${q(ROOT_ENV + "/frontend.env")}`, "frontend-bindings");
  if (frontend.kind === "error") return frontend;
  const gateway = await host(`awk -F= ${q(selected(gatewayKeys) + " {print}")} ${q(ROOT_ENV + "/gateway.env")}`, "gateway-bindings");
  if (gateway.kind === "error") return gateway;
  const ingress = await host(`awk -F= ${q(selected(ingressKeys) + " {print}")} ${q(ROOT_ENV + "/compose.env")}`, "ingress-bindings");
  if (ingress.kind === "error") return ingress;
  const first = envLines(frontend.value, frontendKeys), second = envLines(gateway.value, gatewayKeys), third = envLines(ingress.value, ingressKeys);
  if (first.kind === "error") return first;
  if (second.kind === "error") return second;
  if (third.kind === "error") return third;
  return stageBindings(first.value, second.value, third.value, expected);
}

async function snapshot(host: Host, expected: StagingOrigins, checkpoint?: string, requireEnvironment = false): Promise<Result<{ snapshot: Snapshot; checkpointHash: string }, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value, requireEnvironment);
  if (topology.kind === "error") return topology;
  const config = await bindings(host, expected);
  if (config.kind === "error") return config;
  const current = await host(`test -L ${q(HOST_ROOT + "/current")}\nreadlink -e ${q(HOST_ROOT + "/current")}\nsha256sum ${q(HOST_ROOT + "/bin/anvil")}`, "host-release-identity");
  if (current.kind === "error") return current;
  const lines = current.value.trim().split("\n");
  const binarySha256 = lines[1]?.split(/\s+/)[0];
  if (lines.length !== 2 || !releasePath(lines[0]) || !binarySha256 || !/^[a-f0-9]{64}$/.test(binarySha256)) return err({ code: "HOST_RELEASE_IDENTITY_INVALID" });
  const runtime = await proof(host, topology.value.anvil.id, checkpoint);
  if (runtime.kind === "error") return runtime;
  return ok({ snapshot: { current: lines[0], containers: topology.value, binarySha256, ...config.value,
    runtime: runtime.value.runtime, head: runtime.value.head }, checkpointHash: runtime.value.checkpointHash });
}

async function publicRpc(origin: string, method: "eth_chainId" | "eth_getBlockByNumber", params: unknown[]): Promise<Result<unknown, DeployError>> {
  try {
    const response = await fetch(origin, { method: "POST", redirect: "error", signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(20_000)]),
      headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!response.ok) return err({ code: "PUBLIC_WALLET_RPC_UNAVAILABLE" });
    const raw: unknown = await response.json();
    return record(raw) && raw.id === 1 && raw.jsonrpc === "2.0" && !raw.error && "result" in raw
      ? ok(raw.result) : err({ code: "PUBLIC_WALLET_RPC_INVALID" });
  } catch { return err({ code: "PUBLIC_WALLET_RPC_UNAVAILABLE" }); }
}

async function publicIngress(before: Snapshot): Promise<Result<void, DeployError>> {
  const chain = await publicRpc(before.origins.wallet, "eth_chainId", []);
  if (chain.kind === "error") return chain;
  if (chain.value !== "0x7a69") return err({ code: "PUBLIC_WALLET_CHAIN_MISMATCH" });
  const block = await publicRpc(before.origins.wallet, "eth_getBlockByNumber", [before.head.number, false]);
  if (block.kind === "error") return block;
  if (!record(block.value) || typeof block.value.hash !== "string" || block.value.hash.toLowerCase() !== before.head.hash)
    return err({ code: "PUBLIC_WALLET_FORK_MISMATCH" });
  try {
    const response = await fetch(before.origins.backend + "/api/v1/health", { redirect: "error", signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(20_000)]) });
    return response.status === 401 ? ok(undefined) : err({ code: "SERVICE_GATEWAY_AUTH_REQUIRED" });
  } catch { return err({ code: "SERVICE_GATEWAY_UNREACHABLE" }); }
}

async function preflight(host: Host, origins: StagingOrigins, sha: string, image: string, transaction: string, output: string): Promise<Result<void, DeployError>> {
  const idle = await host(`test ! -e ${q(ACTIVE)}\ndocker volume inspect ${VOLUMES.map(q).join(" ")} >/dev/null\n` +
    `test -f ${q(ROOT_ENV + "/compose.env")}\ntest -x ${q(HOST_ROOT + "/bin/anvil")}`, "host-preflight");
  if (idle.kind === "error") return idle;
  const current = await snapshot(host, origins);
  if (current.kind === "error") return current;
  const accessible = await publicIngress(current.value.snapshot);
  if (accessible.kind === "error") return accessible;
  const handoff: Handoff = { version: 1, sourceSha: sha, image, transaction, project: COMPOSE_PROJECT, before: current.value.snapshot };
  const parsed = parseHandoff(handoff);
  if (parsed.kind === "error") return parsed;
  try {
    await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
    await writeFile(output, JSON.stringify(parsed.value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if (!process.env.GITHUB_OUTPUT) return err({ code: "GITHUB_OUTPUT_REQUIRED" });
    await appendFile(process.env.GITHUB_OUTPUT, `backend_origin=${handoff.before.origins.backend}\nwallet_rpc_origin=${handoff.before.origins.wallet}\nsource_sha=${sha}\n`);
    console.log(JSON.stringify({ check: "staging-preflight", status: "passed", sourceSha: sha, generation: handoff.before.runtime.generation,
      preservedAnvilImage: handoff.before.containers.anvil.imageId, backendOrigin: handoff.before.origins.backend, walletOrigin: handoff.before.origins.wallet }));
    return ok(undefined);
  } catch { return err({ code: "HANDOFF_WRITE_FAILED" }); }
}

async function writeRemote(host: Host, file: string, content: string, operation: string): Promise<Result<void, DeployError>> {
  const result = await host(`set -C\ncat > ${q(file)}\nchmod 600 ${q(file)}`, operation, content);
  return result.kind === "error" ? result : ok(undefined);
}

function preservedGuard(plan: Handoff): string {
  return [plan.before.containers.anvil, plan.before.containers.ingress].map(container =>
    `test "$(docker inspect --format '{{.Id}} {{.Image}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Running}}' ${q(container.id)})" = ` +
    q(`${container.id} ${container.imageId} ${container.startedAt} ${container.restarts} true`)).join("\n") + "\n";
}

async function prepare(host: Host, plan: Handoff, candidate: string, previous: string): Promise<Result<void, DeployError>> {
  const allowed = candidateAllowlist(plan.before, candidate, previous);
  if (allowed.kind === "error") return allowed;
  const current = await snapshot(host, plan.before.origins, plan.before.head.number);
  if (current.kind === "error") return current;
  const unchanged = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
  if (unchanged.kind === "error") return unchanged;
  if (current.value.snapshot.current !== plan.before.current || current.value.snapshot.containers.backend.id !== plan.before.containers.backend.id ||
    current.value.snapshot.containers.gateway.id !== plan.before.containers.gateway.id ||
    JSON.stringify(current.value.snapshot.authorizedDeployments) !== JSON.stringify(plan.before.authorizedDeployments)) return err({ code: "STAGING_CHANGED_AFTER_PREFLIGHT" });
  const directory = releaseDirectory(plan);
  const begin = await host(lock(`test ! -e ${q(ACTIVE)}\n${preservedGuard(plan)}` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}\n` +
    `mkdir -m 700 ${q(directory)}\nmkdir -m 700 ${q(directory + "/deploy")}\n` +
    `printf '%s\\n' preparing > ${q(directory + "/phase")}\n` +
    `printf '%s\\n' ${q(plan.transaction)} > ${q(ACTIVE)}\n` +
    `cp -p ${q(ROOT_ENV + "/gateway.env")} ${q(directory + "/previous.gateway.env")}\n` +
    `if test -e ${q(HOST_ROOT + "/previous")}; then test -L ${q(HOST_ROOT + "/previous")}; readlink -e ${q(HOST_ROOT + "/previous")} > ${q(directory + "/previous-pointer")}; else : > ${q(directory + "/previous-pointer")}; fi\n` +
    `ln -s ${q(HOST_ROOT + "/env")} ${q(directory + "/deploy/env")}`), "begin-release");
  if (begin.kind === "error") return begin;
  // Caddy keeps running from the file it was started with; a changed Caddyfile or
  // ingress image takes effect only through the manual runtime restart.
  for (const filename of ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "Caddyfile"]) {
    let contents: string;
    try { contents = await readFile(path.join("deploy", filename), "utf8"); }
    catch { return err({ code: "RELEASE_SOURCE_MISSING" }); }
    const written = await writeRemote(host, directory + "/deploy/" + filename, contents, "upload-compose");
    if (written.kind === "error") return written;
  }
  const override = composeOverride(plan.before, plan.image);
  const priorOverride = composeOverride(plan.before, plan.before.containers.backend.imageId);
  if (!record(priorOverride.services) || !record(priorOverride.services.gateway) || !record(priorOverride.services.backend)) return err({ code: "ROLLBACK_CONFIG_INVALID" });
  priorOverride.services.gateway.image = plan.before.containers.gateway.imageId;
  // Rollback retains the previous image's exact environment, including legacy APP_ENV-only deployments.
  delete priorOverride.services.backend.environment;
  delete priorOverride.services.gateway.environment;
  for (const [filename, contents] of [
    ["deploy/release.override.json", JSON.stringify(override)],
    ["previous.override.json", JSON.stringify(priorOverride)],
    ["handoff.json", JSON.stringify(plan)],
    ["frontend.json", JSON.stringify({ version: 1, sourceSha: plan.sourceSha, deploymentId: candidate, previousDeploymentId: previous, origin: APP_ORIGIN })],
  ]) {
    const written = await writeRemote(host, directory + "/" + filename, contents + "\n", "write-release-ledger");
    if (written.kind === "error") return written;
  }
  const previousFiles = [...plan.before.containers.backend.configFiles, directory + "/previous.override.json"];
  const saved = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `${compose(previousFiles, plan.before.containers.backend.imageRef)} config --format json > ${q(directory + "/previous.compose.json")}\n` +
    `chmod 600 ${q(directory + "/previous.compose.json")}\n` +
    `${compose(sourceFiles(plan), plan.image)} config --quiet`), "snapshot-compose");
  if (saved.kind === "error") return saved;
  const token = process.env.GHCR_TOKEN, actor = process.env.GITHUB_ACTOR;
  if (!token || !actor || !/^[A-Za-z0-9_-]+(?:\[bot\])?$/.test(actor)) return err({ code: "GHCR_CREDENTIAL_REQUIRED" });
  const imageRevisionFormat = '{{index .Config.Labels "org.opencontainers.image.revision"}}';
  const pulled = await host(lock(ownerGuard(plan) +
    `mkdir -m 700 ${q(directory + "/registry")}\ntrap ${q("rm -rf -- " + q(directory + "/registry"))} EXIT\n` +
    `docker --config ${q(directory + "/registry")} login ghcr.io --username ${q(actor)} --password-stdin >/dev/null\n` +
    `timeout --signal=TERM --kill-after=15s 600 docker --config ${q(directory + "/registry")} pull ${q(plan.image)} >/dev/null\n` +
    `test "$(docker image inspect --format ${q(imageRevisionFormat)} ${q(plan.image)})" = ${q(plan.sourceSha)}\n` +
    `docker image inspect --format '{{.Id}}' ${q(plan.image)} > ${q(directory + "/candidate.image-id")}\n` +
    `printf '%s\\n' prepared > ${q(directory + "/phase")}`), "pull-validated-image", token + "\n", 800_000);
  return pulled.kind === "error" ? pulled : ok(undefined);
}

function setAllowlist(ids: string[]): string {
  return `awk -v ids=${q(ids.join(","))} ${q('BEGIN { found=0 } /^STAGE_DEPLOYMENT_IDS=/ { print "STAGE_DEPLOYMENT_IDS=" ids; found++; next } { print } END { if(found != 1) exit 1 }')} ` +
    `${q(ROOT_ENV + "/gateway.env")} > ${q(ROOT_ENV + "/gateway.env.next")}\n` +
    `chmod 600 ${q(ROOT_ENV + "/gateway.env.next")}\nmv -f ${q(ROOT_ENV + "/gateway.env.next")} ${q(ROOT_ENV + "/gateway.env")}\n`;
}

async function apply(host: Host, plan: Handoff, candidate: string, previous: string): Promise<Result<void, DeployError>> {
  const allowed = candidateAllowlist(plan.before, candidate, previous);
  if (allowed.kind === "error") return allowed;
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = prepared\n` +
    `printf '%s\\n' applying > ${q(directory + "/phase")}\n` +
    `${compose([directory + "/previous.compose.json"], plan.before.containers.backend.imageId)} stop --timeout 90 gateway backend\n` +
    setAllowlist(allowed.value) +
    `${compose(sourceFiles(plan), plan.image)} config --format json > ${q(directory + "/candidate.compose.json")}\n` +
    `timeout --signal=TERM --kill-after=15s 330 ${deployedCompose(plan)} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend\n` +
    `timeout --signal=TERM --kill-after=15s 120 ${deployedCompose(plan)} up -d --no-deps --no-build --pull never --force-recreate gateway\n` +
    `printf '%s\\n' applied > ${q(directory + "/phase")}`), "apply-application-containers", undefined, 800_000);
  if (result.kind === "error") return result;
  return await verify(host, plan, allowed.value);
}

async function verify(host: Host, plan: Handoff, expectedIds: string[]): Promise<Result<void, DeployError>> {
  const candidateImage = await host(`cat ${q(releaseDirectory(plan) + "/candidate.image-id")}`, "candidate-image-identity");
  if (candidateImage.kind === "error") return candidateImage;
  const expectedImage = candidateImage.value.trim();
  if (!imageId(expectedImage)) return err({ code: "CANDIDATE_IMAGE_ID_INVALID" });
  let last: DeployError = { code: "RELEASE_NOT_READY" };
  const deadline = Date.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 18 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const current = await snapshot(host, plan.before.origins, plan.before.head.number, true);
    if (current.kind === "ok") {
      const preserved = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
      if (preserved.kind === "error") return preserved;
      const running = current.value.snapshot;
      if (running.containers.backend.imageId !== expectedImage || running.containers.gateway.imageId !== expectedImage)
        return err({ code: "CANDIDATE_CONTAINER_IMAGE_MISMATCH" });
      if (JSON.stringify(running.authorizedDeployments) !== JSON.stringify(expectedIds)) return err({ code: "CANDIDATE_ALLOWLIST_MISMATCH" });
      const ingress = await publicIngress(running);
      if (ingress.kind === "ok") return ingress;
      last = ingress.error;
    } else last = current.error;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

async function finalize(host: Host, plan: Handoff, candidate: string): Promise<Result<void, DeployError>> {
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = applied\n` +
    `printf '%s\\n' finalizing > ${q(directory + "/phase")}\n` + setAllowlist([candidate]) +
    `${compose(sourceFiles(plan), plan.image)} config --format json > ${q(directory + "/candidate.compose.json")}\n` +
    `timeout --signal=TERM --kill-after=15s 120 ${deployedCompose(plan)} up -d --no-deps --no-build --pull never --force-recreate gateway\n` +
    `printf '%s\\n' finalized > ${q(directory + "/phase")}`), "finalize-gateway-authorization", undefined, 800_000);
  return result.kind === "error" ? result : await verify(host, plan, [candidate]);
}

async function commit(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = finalized\n` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}\n` +
    `printf '%s\\n' ${q(plan.image)} > ${q(directory + "/image")}\n` +
    `ln -s ${q(plan.before.current)} ${q(HOST_ROOT + "/previous.next-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/previous.next-" + plan.transaction)} ${q(HOST_ROOT + "/previous")}\n` +
    `ln -s ${q(directory)} ${q(HOST_ROOT + "/current.next-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/current.next-" + plan.transaction)} ${q(HOST_ROOT + "/current")}\n` +
    `printf '%s\\n' committed > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "commit-release");
  return result.kind === "error" ? result : ok(undefined);
}

async function phase(host: Host, plan: Handoff): Promise<Result<string, DeployError>> {
  const result = await host(`if test -f ${q(releaseDirectory(plan) + "/phase")}; then cat ${q(releaseDirectory(plan) + "/phase")}; else printf '%s\\n' absent; fi`, "release-phase");
  if (result.kind === "error") return result;
  const value = result.value.trim();
  return ["absent", "preparing", "prepared", "applying", "applied", "finalizing", "finalized", "committed", "rolling-back", "rolled-back"].includes(value)
    ? ok(value) : err({ code: "UNKNOWN_RELEASE_PHASE" });
}

async function rollbackHost(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const state = await phase(host, plan);
  if (state.kind === "error") return state;
  if (["absent", "rolled-back"].includes(state.value)) return ok(undefined);
  const directory = releaseDirectory(plan);
  if (state.value === "committed") return ok(undefined);
  if (["preparing", "prepared"].includes(state.value)) {
    const result = await host(lock(ownerGuard(plan) + `rm -rf -- ${q(directory + "/registry")}\nprintf '%s\\n' rolled-back > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "retire-unapplied-release");
    return result.kind === "error" ? result : ok(undefined);
  }
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const expected = await host(`cat ${q(directory + "/candidate.image-id")}`, "rollback-image-identity");
  if (expected.kind === "error") return expected;
  const candidateImage = expected.value.trim();
  if (!imageId(candidateImage)) return err({ code: "ROLLBACK_CANDIDATE_ID_INVALID" });
  for (const service of ["backend", "gateway"] as const) {
    const current = inspected.value.filter(container => container.service === service);
    if (current.length > 1 || current.some(container => ![candidateImage, plan.before.containers[service].imageId].includes(container.imageId) ||
      container.networkMode !== "container:" + plan.before.containers.anvil.id)) return err({ code: "ROLLBACK_CONTAINER_OWNERSHIP_CHANGED" });
  }
  const previousCompose = compose([directory + "/previous.compose.json"], plan.before.containers.backend.imageId);
  const restored = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `current=$(readlink -e ${q(HOST_ROOT + "/current")})\n` +
    `test "$current" = ${q(plan.before.current)} || test "$current" = ${q(directory)}\n` +
    `rm -rf -- ${q(directory + "/registry")}\n` +
    `printf '%s\\n' rolling-back > ${q(directory + "/phase")}\n` +
    `${previousCompose} stop --timeout 90 gateway backend\n` +
    `cp ${q(directory + "/previous.gateway.env")} ${q(ROOT_ENV + "/gateway.env.next")}\nchmod 600 ${q(ROOT_ENV + "/gateway.env.next")}\n` +
    `mv -f ${q(ROOT_ENV + "/gateway.env.next")} ${q(ROOT_ENV + "/gateway.env")}\n` +
    `timeout --signal=TERM --kill-after=15s 330 ${previousCompose} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend\n` +
    `timeout --signal=TERM --kill-after=15s 120 ${previousCompose} up -d --no-deps --no-build --pull never --force-recreate gateway\n` +
    `current=$(readlink -e ${q(HOST_ROOT + "/current")})\n` +
    `test "$current" = ${q(plan.before.current)} || test "$current" = ${q(directory)}\n` +
    `ln -s ${q(plan.before.current)} ${q(HOST_ROOT + "/current.rollback-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/current.rollback-" + plan.transaction)} ${q(HOST_ROOT + "/current")}\n` +
    `prior=$(cat ${q(directory + "/previous-pointer")})\n` +
    `if test -n "$prior"; then case "$prior" in /opt/base-stock/releases/*) ;; *) exit 1;; esac; ` +
    `ln -s "$prior" ${q(HOST_ROOT + "/previous.rollback-" + plan.transaction)}; mv -Tf ${q(HOST_ROOT + "/previous.rollback-" + plan.transaction)} ${q(HOST_ROOT + "/previous")}; ` +
    `elif test "$(readlink ${q(HOST_ROOT + "/previous")} 2>/dev/null || true)" = ${q(plan.before.current)}; then rm ${q(HOST_ROOT + "/previous")}; fi`), "restore-previous-containers", undefined, 800_000);
  if (restored.kind === "error") return restored;
  let last: DeployError = { code: "ROLLBACK_RUNTIME_NOT_READY" };
  const deadline = Date.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 18 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const current = await snapshot(host, plan.before.origins, plan.before.head.number);
    if (current.kind === "ok") {
      const preserved = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
      if (preserved.kind === "error") return preserved;
      if ((["backend", "gateway"] as const).some(service => current.value.snapshot.containers[service].imageId !== plan.before.containers[service].imageId) ||
        JSON.stringify(current.value.snapshot.authorizedDeployments) !== JSON.stringify(plan.before.authorizedDeployments))
        return err({ code: "ROLLBACK_IMAGE_OR_AUTHORIZATION_MISMATCH" });
      const done = await host(lock(ownerGuard(plan) + `printf '%s\\n' rolled-back > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "record-rollback");
      return done.kind === "error" ? done : ok(undefined);
    }
    last = current.error;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

async function frontend(operation: "activate" | "rollback" | "verify", plan: Handoff, candidate: string, previous: string): Promise<Result<void, DeployError>> {
  const script = operation === "verify" ? "scripts/ci/vercel-staging-smoke.mts" : "scripts/ci/vercel-deploy.mts";
  const args = operation === "verify" ? ["release-alias", candidate, plan.sourceSha] : [operation, candidate, plan.sourceSha, previous];
  const environment: NodeJS.ProcessEnv = { ...process.env, FUSION_COORDINATED_RECOVERY: "1" };
  for (const key of Object.keys(environment)) if (key.startsWith("AWS_") || key === "GHCR_TOKEN" || key === "BASE_FORK_UPSTREAM_RPC_URL") delete environment[key];
  const result = await command(process.execPath, ["--import", "./scripts/register.mjs", script, ...args], "vercel-" + operation, undefined, 12 * 60_000, environment);
  return result.kind === "error" ? result : ok(undefined);
}

async function recover(
  host: Host, plan: Handoff, candidate: string, previous: string,
  restoreAlias: () => Promise<Result<void, DeployError>> = () => frontend("rollback", plan, candidate, previous),
): Promise<Result<void, DeployError>> {
  const current = await phase(host, plan);
  if (current.kind === "error") return current;
  if (current.value === "absent") return ok(undefined);
  if (current.value === "rolled-back") {
    // Host rollback can succeed after Vercel rollback failed. Its durable phase
    // proves only that the containers were restored, not that the alias was.
    const owned = await host(lock(`if test -e ${q(ACTIVE)}; then ${ownerGuard(plan)}fi\n` +
      `test "$(cat ${q(releaseDirectory(plan) + "/phase")})" = rolled-back\n` +
      `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}`), "verify-recovery-ownership");
    if (owned.kind === "error") return owned;
    // The existing helper restores only candidate -> previous, accepts an
    // already-restored alias, and refuses an unrelated deployment's handover.
    const alias = await restoreAlias();
    if (alias.kind === "error") return alias;
    console.log(JSON.stringify({ check: "staging-recovery", phase: "rolled-back", deploymentId: previous, status: "alias-verified" }));
  }
  if (current.value === "committed" || current.value === "rolled-back") {
    const cleaned = await host(lock(`if test -e ${q(ACTIVE)}; then ${ownerGuard(plan)}rm -f ${q(ACTIVE)}; fi\n` +
      `rm -rf -- ${q(releaseDirectory(plan) + "/registry")}`), "retire-completed-lease");
    return cleaned.kind === "error" ? cleaned : ok(undefined);
  }
  const alias = await restoreAlias();
  const runtime = await rollbackHost(host, plan);
  return runtime.kind === "error" ? runtime : alias;
}

async function main(): Promise<Result<void, DeployError>> {
  const [operation, filename, candidate, previous, ...extra] = process.argv.slice(2);
  const sha = process.env.GITHUB_SHA, image = process.env.RELEASE_IMAGE;
  const transaction = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  const temporary = process.env.RUNNER_TEMP, config = process.env.FUSION_SSH_CONFIG;
  if (extra.length || !filename || !temporary || !config || !path.resolve(config).startsWith(path.resolve(temporary) + path.sep) ||
    !path.resolve(filename).startsWith(path.resolve(temporary) + path.sep) ||
    !revision(sha) || !transactionId(transaction) || process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_EVENT_NAME !== "push" || process.env.GITHUB_REF !== "refs/heads/master" ||
    process.env.GITHUB_REPOSITORY !== "0xc0de42/base-stock-maxxing") return err({ code: "MASTER_RELEASE_CONTEXT_REQUIRED" });
  const head = await command("git", ["rev-parse", "HEAD"], "source-identity");
  if (head.kind === "error") return head;
  if (head.value.trim() !== sha) return err({ code: "RELEASE_SOURCE_SHA_MISMATCH" });
  const host = hostAdapter(config);
  const origins = configuredOrigins(process.env.STAGING_BACKEND_ORIGIN, process.env.STAGING_WALLET_RPC_ORIGIN);
  if (operation === "preflight") {
    if (candidate || previous || !imageDigest(image)) return err({ code: "INVALID_PREFLIGHT_ARGUMENTS" });
    if (origins.kind === "error") return origins;
    return await preflight(host, origins.value, sha, image, transaction, path.resolve(filename));
  }
  if (!candidate || !previous || !["release", "recover"].includes(operation ?? "")) return err({ code: "INVALID_RELEASE_ARGUMENTS" });
  let raw: unknown;
  try { raw = JSON.parse(await readFile(filename, "utf8")); }
  catch { return err({ code: "STAGING_HANDOFF_UNREADABLE" }); }
  const parsed = parseHandoff(raw);
  if (parsed.kind === "error") return parsed;
  const plan = parsed.value;
  if (plan.sourceSha !== sha || plan.transaction !== transaction || (image !== undefined && image !== plan.image)) return err({ code: "STAGING_HANDOFF_CONTEXT_MISMATCH" });
  const allowlist = candidateAllowlist(plan.before, candidate, previous);
  if (allowlist.kind === "error") return allowlist;
  // Recovery only restores what the handoff recorded, so it must not depend on release configuration.
  if (operation === "recover") return await recover(host, plan, candidate, previous);
  if (origins.kind === "error") return origins;
  if (origins.value.backend !== plan.before.origins.backend || origins.value.wallet !== plan.before.origins.wallet)
    return err({ code: "STAGING_HANDOFF_CONTEXT_MISMATCH" });
  const result = await coordinateRelease(async step => {
    console.log(JSON.stringify({ check: "staging-release", operation: step, status: "running", sourceSha: sha }));
    switch (step) {
      case "prepare": return await prepare(host, plan, candidate, previous);
      case "apply": return await apply(host, plan, candidate, previous);
      case "activate": return await frontend("activate", plan, candidate, previous);
      case "finalize": return await finalize(host, plan, candidate);
      case "verify": return await frontend("verify", plan, candidate, previous);
      case "commit": return await commit(host, plan);
      case "frontend-rollback": {
        // A lost SSH response after durable commit is not a failed deployment.
        const state = await phase(host, plan);
        return state.kind === "error" ? state : state.value === "committed" ? ok(undefined) : await frontend("rollback", plan, candidate, previous);
      }
      case "host-rollback": return await rollbackHost(host, plan);
    }
  });
  if (result.kind === "ok") console.log(JSON.stringify({ check: "staging-release", status: "committed", sourceSha: sha, image: plan.image,
    preservedAnvilImage: plan.before.containers.anvil.imageId, generation: plan.before.runtime.generation, frontend: APP_ORIGIN, deploymentId: candidate }));
  return result;
}

// Adapters allow CI to exercise real command generation and recovery without a host.
export { apply as applyApplication, rollbackHost as restoreApplications, recover as recoverRelease };

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.on("SIGINT", cancelRelease);
  process.on("SIGTERM", cancelRelease);
  try {
    const result = await main();
    if (result.kind === "error") { console.error(JSON.stringify(result.error)); process.exitCode = 1; }
  } catch { console.error(JSON.stringify({ code: cancellation.signal.aborted ? "RELEASE_CANCELLED" : "STAGING_RELEASE_UNEXPECTED_FAILURE" })); process.exitCode = 1; }
  finally { process.removeListener("SIGINT", cancelRelease); process.removeListener("SIGTERM", cancelRelease); }
}
