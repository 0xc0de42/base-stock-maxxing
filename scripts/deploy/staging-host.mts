/** Runner-side adapters for the staging host, shared by the release coordinator and the Anvil restart.
 * Subprocess output is captured privately and reduced to stable error codes. */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { releaseIdSchema } from "../../packages/fusion-read/src/serviceCredential.js";
import { COMPOSE_PROJECT, HOST_ROOT, DEPLOYMENT_SOCKET, SERVICE_CREDENTIAL, SERVICE_DIRECTORY, envLines, parseContainer, record, runtimeProof, shellQuote as q,
  stageBindings, type Container, type DeployError, type RuntimeProof, type Snapshot, type StagingOrigins } from "./staging-policy.mjs";

export type CommandResult = Result<string, DeployError>;
export type Host = (body: string, operation: string, input?: string, timeout?: number) => Promise<CommandResult>;
export const ROOT_ENV = `${HOST_ROOT}/env/stage`;
export const ACTIVE = `${HOST_ROOT}/deployment.active`;
/** Committed deploy files every release and Anvil restart uploads; the Caddyfile is bind-mounted relative to them. */
export const DEPLOY_SOURCES = ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "Caddyfile"] as const;
/** Releases and restarts render this one file set, so Anvil's and Caddy's Compose configuration hash stays stable. */
export const deployComposeFiles = (directory: string) =>
  ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "release.override.json"].map(file => `${directory}/deploy/${file}`);
export const cancellation = new AbortController();
const activeChildren = new Set<() => void>();
export const cancelOperations = () => { cancellation.abort(); for (const terminate of activeChildren) terminate(); };
const inspectFormat = '{"id":{{json .Id}},"imageId":{{json .Image}},"imageRef":{{json .Config.Image}},' +
  '"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},' +
  '"running":{{json .State.Running}},' +
  // The whole State: Docker 29.1 fails the template on `.State.Health` for containers without a healthcheck.
  '"state":{{json .State}},' +
  '"startedAt":{{json .State.StartedAt}},"restarts":{{json .RestartCount}},"networkMode":{{json .HostConfig.NetworkMode}},' +
  '"networks":[{{range $name, $_ := .NetworkSettings.Networks}}{{json $name}},{{end}}null],' +
  // Newer Docker renders an unset HostIP field as "invalid IP" when the field is accessed directly.
  '"ports":[{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}{"port":{{json $p}},"binding":{{json .}}},{{end}}{{end}}null],' +
  '"configFiles":{{json (index .Config.Labels "com.docker.compose.project.config_files")}},' +
  '"environment":[{{range .Config.Env}}{{if or (eq . "ENV=STAGING") (eq . "ENV=DEV") (eq . "ENV=PROD") (eq . "APP_ENV=stage") (eq . "APP_ENV=dev") (eq . "APP_ENV=prod")}}{{json .}},{{end}}{{end}}null],' +
  '"mounts":{{json .Mounts}}}';

const publishing = new Set(["start-applications", "apply-application-containers", "restore-previous-containers"]);
const publicationErrors = new Set([
  "LOCAL_HEAD_UNAVAILABLE", "LOCAL_HEAD_INVALID", "LOCAL_HEAD_READ_FAILED", "LOCAL_HEAD_TIMEOUT", "PONDER_NOT_READY",
  "UNPROVEN_PUBLICATION", "MIGRATION_IO", "INVALID_PUBLICATION", "INVALID_MIGRATION_LOGIN", "INVALID_MIGRATION_CONFIG",
]);

/** Capture privately: subprocess exceptions and stderr can contain credentials. */
export async function command(program: string, args: string[], operation: string, input?: string, timeout = 45_000,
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
    // Keep SSH and Docker diagnostics private. Only accept the publisher's
    // fixed failure vocabulary, never SQL, credentials or arbitrary stderr.
    let tail = "";
    child.stderr.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) terminate();
      if (publishing.has(operation)) tail = (tail + chunk.toString("utf8")).slice(-4096);
    });
    child.once("error", () => finish(err({ code: "DEPLOY_COMMAND_FAILED", operation })));
    child.once("close", code => {
      if (!failed && code === 0) return finish(ok(output));
      const reason = tail.match(/^FUSION_PUBLISH_FAILURE ([A-Z_]+)$/m)?.[1];
      const failure = !failed && reason && publicationErrors.has(reason) ? reason : "DEPLOY_COMMAND_FAILED";
      finish(err({ code: failure, operation }));
    });
    child.stdin.on("error", () => { /* The exit status handles an early remote exit. */ });
    child.stdin.end(input);
  });
}

/** Every host program runs as root under strict bash with the staging selectors and no inherited Compose selection. */
const hostProgram = (body: string) => "set -euo pipefail\numask 077\nexport ENV=STAGING APP_ENV=stage\nunset COMPOSE_FILE COMPOSE_PROFILES\n" + body;
export function hostAdapter(config: string): Host {
  return (body, operation, input, timeout = 90_000) => command("ssh", ["-F", config, "fusion-staging",
    "sudo -n bash -c " + q(hostProgram(body))], operation, input, timeout);
}
/** The same programs without SSH, for the coordinator that systemd runs as root on the host itself. */
export const localHost: Host = (body, operation, input, timeout = 90_000) => command("bash", ["-c", hostProgram(body)], operation, input, timeout);
/** Serializes host mutations between releases and restarts. */
export const lock = (body: string) => `exec 9>${q(HOST_ROOT + "/deployment.lock")}\nflock -w 660 9\n${body}`;
export const compose = (files: string[], image: string) => `env ENV=STAGING APP_ENV=stage SPLIT_IMAGE=${q(image)} docker compose --project-name ${q(COMPOSE_PROJECT)} --env-file ${q(ROOT_ENV + "/compose.env")} ${files.map(file => "-f " + q(file)).join(" ")}`;

export async function jsonCommand(host: Host, body: string, operation: string): Promise<Result<unknown, DeployError>> {
  const result = await host(body, operation);
  if (result.kind === "error") return result;
  try { const value: unknown = JSON.parse(result.value); return ok(value); }
  catch { return err({ code: "HOST_RESPONSE_INVALID", operation }); }
}

/** Replaces the inspected State with its health status (null without a healthcheck). */
export function withHealth(raw: unknown): unknown {
  if (!record(raw) || !("state" in raw)) return raw;
  const { state, ...rest } = raw;
  const health = record(state) && record(state.Health) ? state.Health.Status : null;
  return { ...rest, health };
}

/** Project containers, minus finished one-shot jobs. Only the formatter's selected fields leave the host. */
export async function containers(host: Host): Promise<Result<Container[], DeployError>> {
  const result = await host(`ids=$(docker container ls --all --quiet --no-trunc --filter ${q("label=com.docker.compose.project=" + COMPOSE_PROJECT)})\n` +
    `test -n "$ids"\nwhile IFS= read -r id; do docker inspect --format ${q(inspectFormat)} "$id"; done <<< "$ids"`, "inspect-containers");
  if (result.kind === "error") return result;
  const parsed: Container[] = [];
  try {
    for (const line of result.value.trim().split("\n")) {
      const raw = withHealth(JSON.parse(line));
      if (record(raw) && Array.isArray(raw.networks) && raw.networks.at(-1) === null) raw.networks.pop();
      if (record(raw) && !raw.running && typeof raw.service === "string" &&
        ["bootstrap", "populate", "permissions", "provision", "migrate", "publish", "db-bootstrap"].includes(raw.service)) continue;
      const current = parseContainer(raw);
      if (current.kind === "error") return current;
      parsed.push(current.value);
    }
    return ok(parsed);
  } catch { return err({ code: "CONTAINER_INSPECTION_INVALID" }); }
}

/** Only the two chain transports are visible in the fork namespace. */
function probeSource(checkpoint?: string): string {
  return `const rpc = async (url, method, params) => {
 const r = await fetch(url, { method: 'POST', redirect:'error', signal: AbortSignal.timeout(15000),
   headers: {'content-type':'application/json'}, body: JSON.stringify({jsonrpc:'2.0',id:1,method,params}) });
 if (!r.ok) throw new Error('probe');
 const x = await r.json(); if (x.error || x.id !== 1 || x.jsonrpc !== '2.0') throw new Error('probe'); return x.result;
};
(async () => { try {
 const queue = 'http://127.0.0.1:8545', wallet = 'http://wallet:8546';
 const chainId = await rpc(queue,'eth_chainId',[]);
 const walletChainId = await rpc(wallet,'eth_chainId',[]);
 const head = await rpc(queue,'eth_getBlockByNumber',['latest',false]);
 const height = ${checkpoint ? JSON.stringify(checkpoint) : "head.number"};
 const checkpoint = await rpc(queue,'eth_getBlockByNumber',[height,false]);
 const publicBlock = await rpc(wallet,'eth_getBlockByNumber',[height,false]);
 console.log(JSON.stringify({chainId,walletChainId,head:{number:head.number,hash:head.hash},
   checkpointHash:checkpoint.hash,walletCheckpointHash:publicBlock.hash}));
} catch { process.exitCode = 1; } })();`;
}

const statusCommand = (role: "runtime" | "health") =>
  `test -S ${q(DEPLOYMENT_SOCKET)}\ntest "$(stat -c '%u:%g:%a' ${q(DEPLOYMENT_SOCKET)})" = 10001:11003:660\n` +
  `test "$(stat -c '%u:%g:%a' /run/fusion/stage/deployment)" = 10001:11003:750\n` +
  `setpriv --reuid=11003 --regid=11003 --clear-groups --no-new-privs curl -q --noproxy '*' --fail --silent --max-time 15 ` +
  `--unix-socket ${q(DEPLOYMENT_SOCKET)} http://localhost/api/v1/${role}`;

/** Read Fusion through the dedicated host socket as the deployment user. Never use a public HTTP fallback. */
export async function proof(host: Host, anvil: string, checkpoint?: string): Promise<Result<RuntimeProof, DeployError>> {
  const runtime = await jsonCommand(host, statusCommand("runtime"), "deployment-runtime");
  if (runtime.kind === "error") return runtime;
  const health = await jsonCommand(host, statusCommand("health"), "deployment-health");
  if (health.kind === "error") return health;
  const chain = await jsonCommand(host, `docker exec ${q(anvil)} node --input-type=commonjs -e ${q(probeSource(checkpoint))}`, "chain-proof");
  if (chain.kind === "error") return chain;
  if (!record(chain.value)) return err({ code: "STAGING_RUNTIME_NOT_READY" });
  return runtimeProof({ ...chain.value, runtime: runtime.value, health: health.value });
}

/** Long enough for a missed renewal or two; fusion-credential.timer extends it daily. */
const CREDENTIAL_SECONDS = 7 * 24 * 60 * 60;
const directoryGuard = `test "$(stat -c '%u:%g:%a' ${q(SERVICE_DIRECTORY)})" = 0:11006:750\n`;
const credentialGuard = directoryGuard + `test -f ${q(SERVICE_CREDENTIAL)}\ntest "$(stat -c '%u:%g:%a' ${q(SERVICE_CREDENTIAL)})" = 0:11006:640\n` +
  `grep -Eqx 'token=[a-f0-9]{64}' ${q(SERVICE_CREDENTIAL)}\n`;
/** Replaces the file in one rename, so a reader sees either the old credential or the new one. */
const replaceCredential = (write: string) => `next=$(mktemp ${q(SERVICE_CREDENTIAL + ".XXXXXXXX")})\ntrap 'rm -f -- "$next"' EXIT\n${write} > "$next"\n` +
  `grep -Eqx 'token=[a-f0-9]{64}' "$next"\nchown 0:11006 "$next"\nchmod 0640 "$next"\nmv -Tf "$next" ${q(SERVICE_CREDENTIAL)}\ntrap - EXIT\n`;
const expiry = `"$(($(date +%s) + ${CREDENTIAL_SECONDS}))"`;

/** A new token for one release. It is generated on the host and only builtins handle it, so it is never an argument or output. */
export const issueCredential = (release: string) => directoryGuard +
  replaceCredential(`printf 'environment=stage\\nrelease=%s\\nexpires=%s\\ntoken=%s\\n' ${q(release)} ${expiry} "$(openssl rand -hex 32)"`);

/** Extends the same token, and only for the active release, so no request in flight can lose its credential. */
export const renewCredential = credentialGuard +
  `test "$(awk -F= '$1=="release" {print $2}' ${q(SERVICE_CREDENTIAL)})" = "$(basename "$(readlink -e ${q(HOST_ROOT + "/current")})")"\n` +
  replaceCredential(`awk -v expires=${expiry} '/^expires=/ {print "expires=" expires; next} {print}' ${q(SERVICE_CREDENTIAL)}`);

/** The release named by the current, unexpired service credential. The token itself stays on the host. */
export async function credentialRelease(host: Host): Promise<Result<string, DeployError>> {
  const read = await host(credentialGuard + `awk '!/^token=/' ${q(SERVICE_CREDENTIAL)}\nprintf 'now=%s\\n' "$(date +%s)"`, "service-credential");
  if (read.kind === "error") return read;
  const fields = envLines(read.value, ["environment", "release", "expires", "now"]);
  if (fields.kind === "error") return fields;
  const { environment, release, expires, now } = fields.value;
  return environment === "stage" && releaseIdSchema.safeParse(release).success && Number(expires) > Number(now)
    ? ok(release) : err({ code: "SERVICE_CREDENTIAL_INVALID" });
}

/** Selected non-secret keys from the host env files, checked against the configured origins. */
export async function bindings(host: Host, expected: StagingOrigins): Promise<Result<StagingOrigins, DeployError>> {
  const roleKeys = ["APP_ENV", "BACKEND_AUTH_MODE", "PUBLIC_APP_ORIGIN", "SERVICE_CREDENTIAL_FILE"];
  const frontendKeys = [...roleKeys, "BACKEND_URL", "WALLET_RPC_URL"];
  const ingressKeys = ["STAGING_APP_HOST", "STAGING_RPC_HOST"];
  const selected = (keys: string[]) => keys.map(key => `$1==${JSON.stringify(key)}`).join(" || ");
  const frontend = await host(`awk -F= ${q(selected(frontendKeys) + " {print}")} ${q(ROOT_ENV + "/frontend.env")}`, "frontend-bindings");
  if (frontend.kind === "error") return frontend;
  const api = await host(`awk -F= ${q(selected(roleKeys) + " {print}")} ${q(ROOT_ENV + "/backend.env")}`, "api-bindings");
  if (api.kind === "error") return api;
  const ingress = await host(`awk -F= ${q(selected(ingressKeys) + " {print}")} ${q(ROOT_ENV + "/compose.env")}`, "ingress-bindings");
  if (ingress.kind === "error") return ingress;
  const first = envLines(frontend.value, frontendKeys), second = envLines(api.value, roleKeys), third = envLines(ingress.value, ingressKeys);
  if (first.kind === "error") return first;
  if (second.kind === "error") return second;
  if (third.kind === "error") return third;
  return stageBindings(first.value, second.value, third.value, expected);
}

/** From the frontend's own network position, Fusion refuses a request without the service credential. */
export async function privateApi(host: Host): Promise<Result<void, DeployError>> {
  const source = "fetch('http://backend:3001/api/v1/health', { redirect: 'error', signal: AbortSignal.timeout(15000) })" +
    ".then(response => console.log(response.status), () => { process.exitCode = 1; });";
  const status = await host(`frontend=$(docker container ls --quiet --no-trunc ${["project=" + COMPOSE_PROJECT, "service=frontend"].map(label =>
    `--filter ${q("label=com.docker.compose." + label)}`).join(" ")})\ntest -n "$frontend"\ndocker exec "$frontend" node --input-type=commonjs -e ${q(source)}`, "private-api");
  if (status.kind === "error") return err({ code: "SERVICE_API_UNREACHABLE" });
  return status.value.trim() === "401" ? ok(undefined) : err({ code: "SERVICE_API_AUTH_REQUIRED" });
}

/** The application's public configuration: it reached Fusion with its credential and names this chain and wallet origin. */
export function applicationReady(configuration: unknown, origins: StagingOrigins): Result<void, DeployError> {
  if (!record(configuration) || configuration.configured !== true || !record(configuration.manifest)) return err({ code: "STAGING_APP_NOT_CONFIGURED" });
  return configuration.manifest.chainId === 31337 && configuration.localWalletRpc === origins.wallet
    ? ok(undefined) : err({ code: "STAGING_APP_CONFIGURATION_MISMATCH" });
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

/** Both HTTPS origins: the wallet RPC serves this fork's block and the application is configured, while the API stays private. */
export async function publicIngress(host: Host, origins: StagingOrigins, head: Snapshot["head"]): Promise<Result<void, DeployError>> {
  const authenticated = await privateApi(host);
  if (authenticated.kind === "error") return authenticated;
  const chain = await publicRpc(origins.wallet, "eth_chainId", []);
  if (chain.kind === "error") return chain;
  if (chain.value !== "0x7a69") return err({ code: "PUBLIC_WALLET_CHAIN_MISMATCH" });
  const block = await publicRpc(origins.wallet, "eth_getBlockByNumber", [head.number, false]);
  if (block.kind === "error") return block;
  if (!record(block.value) || typeof block.value.hash !== "string" || block.value.hash.toLowerCase() !== head.hash)
    return err({ code: "PUBLIC_WALLET_FORK_MISMATCH" });
  try {
    const response = await fetch(origins.app + "/api/config", { redirect: "error", signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(20_000)]) });
    return response.ok ? applicationReady(await response.json(), origins) : err({ code: "STAGING_APP_UNREACHABLE" });
  } catch { return err({ code: "STAGING_APP_UNREACHABLE" }); }
}

/**
 * Puts the boot coordinator and its Node from a verified image into a release directory, where
 * fusion-runtime.service runs them. Node is stored once per digest; releases link to it.
 */
export function installHostRuntime(directory: string, image: string): string {
  const target = q(directory + "/host"), next = q(directory + "/host/node.next");
  return `container=$(docker create --pull never ${q(image)})\ntrap 'docker rm "$container" >/dev/null' EXIT\nmkdir -m 755 ${target}\n` +
    `docker cp "$container":/app/backend/dist/host-runtime.mjs ${target}/runtime.mjs\ndocker cp -L "$container":/usr/local/bin/node ${next}\n` +
    `chmod 755 ${next}\nshared=${q(HOST_ROOT + "/bin")}/node-$(sha256sum ${next} | cut -d ' ' -f 1)\nmv -Tf ${next} "$shared"\n` +
    `ln -s "$shared" ${target}/node\n${target}/node --check ${target}/runtime.mjs\n`;
}
const BOOT_UNIT = "fusion-runtime.service";
const HOST_SETUP = "copy infra/aws/lightsail/host to the host, run `sudo bash setup.sh` there";
/** What an operator does about each state in which systemd does not own the next shutdown and boot. */
const BOOT_UNIT_ACTIONS = {
  missing: `is not installed. To fix it, ${HOST_SETUP}, then run \`sudo systemctl start ${BOOT_UNIT}\`.`,
  disabled: `is not enabled. Run \`sudo systemctl enable --now ${BOOT_UNIT}\`.`,
  masked: `is masked. Run \`sudo systemctl unmask ${BOOT_UNIT}\`, ${HOST_SETUP}, then run \`sudo systemctl start ${BOOT_UNIT}\`.`,
  inactive: `is enabled but did not start. Read \`sudo journalctl -u ${BOOT_UNIT}\`, fix the cause, then run \`sudo systemctl start ${BOOT_UNIT}\`.`,
  unknown: `could not be checked. Run \`systemctl status ${BOOT_UNIT}\` on the host.`,
} as const;
type BootUnitProblem = keyof typeof BOOT_UNIT_ACTIONS;
export type BootUnit = { status: "ready" } | { status: "action-required"; state: BootUnitProblem; action: string };
const bootUnitProblem = (value: string): value is BootUnitProblem => Object.hasOwn(BOOT_UNIT_ACTIONS, value);

/** `systemctl start` also succeeds when a unit's condition skips it, so only the resulting state counts.
 * A unit the operator disabled or masked is reported, never started. */
const armProgram = `enabled=$(systemctl is-enabled ${BOOT_UNIT} 2>/dev/null) || true
case "$enabled" in
  enabled) ;;
  not-found) echo missing; exit 0 ;;
  masked*) echo masked; exit 0 ;;
  "") echo unknown; exit 0 ;;
  *) echo disabled; exit 0 ;;
esac
systemctl start ${BOOT_UNIT} >/dev/null 2>&1 || true
if systemctl is-active --quiet ${BOOT_UNIT}; then echo ready; else echo inactive; fi`;

/** Hands shutdown of a committed, serving runtime to systemd. It never fails its caller: the deployment is already
 * durable, so a problem is something for the operator to fix and no reason to roll back. */
export async function armBootUnit(host: Host): Promise<BootUnit> {
  let answer: CommandResult;
  try { answer = await host(armProgram, "arm-boot-unit", undefined, 120_000); }
  catch { answer = err({ code: "BOOT_UNIT_CHECK_FAILED" }); }
  const state = answer.kind === "ok" ? answer.value.trim() : "unknown";
  if (state === "ready") return { status: "ready" };
  const problem = bootUnitProblem(state) ? state : "unknown";
  return { status: "action-required", state: problem, action: `${BOOT_UNIT} ${BOOT_UNIT_ACTIONS[problem]} ` +
    "The deployment is committed and was not rolled back. Do not reboot or stop the host before " +
    `\`systemctl is-enabled ${BOOT_UNIT}\` prints enabled and \`systemctl is-active ${BOOT_UNIT}\` prints active. ` +
    "Otherwise staging stays down until an operator recovers it." };
}
/** For coordinators that run in GitHub Actions: one evidence line and, if needed, a warning on the run's page. */
export function announceBootUnit(check: string, unit: BootUnit): void {
  console.log(JSON.stringify({ check, operation: "boot-unit", ...unit }));
  if (unit.status === "action-required") console.log(`::warning title=Boot unit needs an operator (${unit.state})::${unit.action}`);
}

/** Copies the committed deploy files into a new release directory. */
export async function uploadSources(host: Host, directory: string): Promise<Result<void, DeployError>> {
  for (const filename of DEPLOY_SOURCES) {
    let contents: string;
    try { contents = await readFile(path.join("deploy", filename), "utf8"); }
    catch { return err({ code: "RELEASE_SOURCE_MISSING" }); }
    const written = await writeRemote(host, directory + "/deploy/" + filename, contents, "upload-compose");
    if (written.kind === "error") return written;
  }
  return ok(undefined);
}

/** Pulls the validated image with a registry login that lasts for this command only, and records its local id.
 * The image must carry the revision being deployed. */
export async function pullReleaseImage(host: Host, guard: string, directory: string, image: string, sha: string): Promise<Result<void, DeployError>> {
  const token = process.env.GHCR_TOKEN, actor = process.env.GITHUB_ACTOR;
  if (!token || !actor || !/^[A-Za-z0-9_-]+(?:\[bot\])?$/.test(actor)) return err({ code: "GHCR_CREDENTIAL_REQUIRED" });
  const registry = directory + "/registry";
  const imageRevisionFormat = '{{index .Config.Labels "org.opencontainers.image.revision"}}';
  const pulled = await host(lock(guard +
    `mkdir -m 700 ${q(registry)}\ntrap ${q("rm -rf -- " + q(registry))} EXIT\n` +
    `docker --config ${q(registry)} login ghcr.io --username ${q(actor)} --password-stdin >/dev/null\n` +
    `timeout --signal=TERM --kill-after=15s 600 docker --config ${q(registry)} pull ${q(image)} >/dev/null\n` +
    `test "$(docker image inspect --format ${q(imageRevisionFormat)} ${q(image)})" = ${q(sha)}\n` +
    `docker image inspect --format '{{.Id}}' ${q(image)} > ${q(directory + "/candidate.image-id")}`), "pull-validated-image", token + "\n", 800_000);
  return pulled.kind === "error" ? pulled : ok(undefined);
}

/** Creates a new mode-0600 file from stdin; an existing file is an error. */
export async function writeRemote(host: Host, file: string, content: string, operation: string): Promise<Result<void, DeployError>> {
  const result = await host(`set -C\ncat > ${q(file)}\nchmod 600 ${q(file)}`, operation, content);
  return result.kind === "error" ? result : ok(undefined);
}
