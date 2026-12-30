/** Runner-side adapters for the staging host, shared by the release coordinator and the Anvil restart.
 * Subprocess output is captured privately and reduced to stable error codes. */
import { spawn } from "node:child_process";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { COMPOSE_PROJECT, HOST_ROOT, DEPLOYMENT_SOCKET, PREVIEW_FILE, envLines, parseContainer, record, runtimeProof, shellQuote as q, stageBindings,
  type Container, type DeployError, type RuntimeProof, type Snapshot, type StagingOrigins } from "./staging-policy.mjs";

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
    child.stderr.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 8 * 1024 * 1024) terminate(); });
    child.once("error", () => finish(err({ code: "DEPLOY_COMMAND_FAILED", operation })));
    child.once("close", code => finish(!failed && code === 0 ? ok(output) : err({ code: "DEPLOY_COMMAND_FAILED", operation })));
    child.stdin.on("error", () => { /* The exit status handles an early remote exit. */ });
    child.stdin.end(input);
  });
}

/** Every host program runs as root under strict bash with the staging selectors and no inherited Compose selection. */
export function hostAdapter(config: string): Host {
  return (body, operation, input, timeout = 90_000) => command("ssh", ["-F", config, "fusion-staging",
    "sudo -n bash -c " + q("set -euo pipefail\numask 077\nexport ENV=STAGING APP_ENV=stage\nunset COMPOSE_FILE COMPOSE_PROFILES\n" + body)], operation, input, timeout);
}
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

export const previewGuard = `test "$(stat -c '%u:%g:%a' /run/fusion/stage/preview)" = 0:11006:750\n` +
  `test -f ${q(PREVIEW_FILE)}\ntest "$(stat -c '%u:%g:%a' ${q(PREVIEW_FILE)})" = 0:11006:640\n`;

/** Selected non-secret keys from the host env files, checked against the configured origins. */
export async function bindings(host: Host, expected: StagingOrigins): Promise<Result<Pick<Snapshot, "origins" | "authorizedDeployments">, DeployError>> {
  const frontendKeys = ["BACKEND_URL", "WALLET_RPC_URL", "PUBLIC_APP_ORIGIN"];
  const apiKeys = ["VERCEL_OWNER_ID", "VERCEL_PROJECT_ID", "STAGE_DEPLOYMENT_IDS_FILE", "BACKEND_AUTH_MODE", "PUBLIC_APP_ORIGIN", "APP_ENV"];
  const ingressKeys = ["STAGING_API_HOST", "STAGING_RPC_HOST"];
  const selected = (keys: string[]) => keys.map(key => `$1==${JSON.stringify(key)}`).join(" || ");
  const frontend = await host(`awk -F= ${q(selected(frontendKeys) + " {print}")} ${q(ROOT_ENV + "/frontend.env")}`, "frontend-bindings");
  if (frontend.kind === "error") return frontend;
  const api = await host(`awk -F= ${q(selected(apiKeys) + " {print}")} ${q(ROOT_ENV + "/backend.env")}`, "api-bindings");
  if (api.kind === "error") return api;
  const preview = await host(previewGuard + `cat ${q(PREVIEW_FILE)}`, "preview-bindings");
  if (preview.kind === "error") return preview;
  const ingress = await host(`awk -F= ${q(selected(ingressKeys) + " {print}")} ${q(ROOT_ENV + "/compose.env")}`, "ingress-bindings");
  if (ingress.kind === "error") return ingress;
  const first = envLines(frontend.value, frontendKeys), second = envLines(api.value, apiKeys), third = envLines(ingress.value, ingressKeys);
  if (first.kind === "error") return first;
  if (second.kind === "error") return second;
  if (third.kind === "error") return third;
  return stageBindings(first.value, { ...second.value, deployments: preview.value.replace(/\r?\n$/, "") }, third.value, expected);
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

/** Both HTTPS origins: the wallet RPC serves this fork's block, the direct API host demands authentication. */
export async function publicIngress(origins: StagingOrigins, head: Snapshot["head"]): Promise<Result<void, DeployError>> {
  const chain = await publicRpc(origins.wallet, "eth_chainId", []);
  if (chain.kind === "error") return chain;
  if (chain.value !== "0x7a69") return err({ code: "PUBLIC_WALLET_CHAIN_MISMATCH" });
  const block = await publicRpc(origins.wallet, "eth_getBlockByNumber", [head.number, false]);
  if (block.kind === "error") return block;
  if (!record(block.value) || typeof block.value.hash !== "string" || block.value.hash.toLowerCase() !== head.hash)
    return err({ code: "PUBLIC_WALLET_FORK_MISMATCH" });
  try {
    const response = await fetch(origins.backend + "/api/v1/health", { redirect: "error", signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(20_000)]) });
    return response.status === 401 ? ok(undefined) : err({ code: "SERVICE_API_AUTH_REQUIRED" });
  } catch { return err({ code: "SERVICE_API_UNREACHABLE" }); }
}

/** Creates a new mode-0600 file from stdin; an existing file is an error. */
export async function writeRemote(host: Host, file: string, content: string, operation: string): Promise<Result<void, DeployError>> {
  const result = await host(`set -C\ncat > ${q(file)}\nchmod 600 ${q(file)}`, operation, content);
  return result.kind === "error" ? result : ok(undefined);
}
