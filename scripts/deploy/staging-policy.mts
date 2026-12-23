import { err, none, ok, some, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";
import { decodeRuntime, type PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";

export const HOST_ROOT = "/opt/base-stock";
export const COMPOSE_PROJECT = "fusion-lightsail";
export const APP_ORIGIN = "https://fusion-stg.vercel.app";
export const IMAGE_REPOSITORY = "ghcr.io/0xc0de42/base-stock-maxxing";
export const VERCEL_TEAM = "team_zlrJWICwg8sZmHkIMwlk5hKt";
export const VERCEL_PROJECT = "prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp";
/** Must equal the caddy image in deploy/compose.ingress.yaml; tests/ci/ingress.test.mts enforces it. */
export const INGRESS_IMAGE = "caddy@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7";
/** The only public listeners: Caddy's, published by the namespace owner (anvil). */
export const INGRESS_PORTS = [{ port: "443/tcp", hostIp: "", hostPort: "443" }, { port: "80/tcp", hostIp: "", hostPort: "80" }] as const;
export const VOLUMES = ["fusion-lightsail_chain", "fusion-lightsail_catalog", "fusion-lightsail_cache", "fusion-lightsail_caddy_data"] as const;
export type DeployError = { code: string; operation?: string };
export type JsonObject = Record<string, unknown>;
export const record = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
export const revision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
export const containerId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const imageId = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
export const deploymentId = (value: unknown): value is string => typeof value === "string" && /^dpl_[A-Za-z0-9]+$/.test(value);
export const imageDigest = (value: unknown): value is string => typeof value === "string" && new RegExp("^" + IMAGE_REPOSITORY.replaceAll(".", "\\.") + "@sha256:[a-f0-9]{64}$").test(value);
export const transactionId = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]*-[1-9][0-9]*$/.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^0x[a-fA-F0-9]{64}$/.test(value);
const hex = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]+$/.test(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function publicOrigin(value: unknown): Result<string, DeployError> {
  if (typeof value !== "string" || value.length > 253) return err({ code: "INVALID_STAGING_ORIGIN" });
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== value || url.username || url.password || url.port ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(url.hostname) ||
      url.hostname === "localhost" || url.hostname.endsWith(".localhost")) return err({ code: "INVALID_STAGING_ORIGIN" });
    return ok(value);
  } catch { return err({ code: "INVALID_STAGING_ORIGIN" }); }
}

export type StagingOrigins = { backend: string; wallet: string };

/** The fixed public origins come from release configuration, never from whatever the host happens to hold. */
export function configuredOrigins(backend: unknown, wallet: unknown): Result<StagingOrigins, DeployError> {
  const api = publicOrigin(backend), rpc = publicOrigin(wallet);
  if (api.kind === "error" || rpc.kind === "error" || new Set([APP_ORIGIN, api.value, rpc.value]).size !== 3)
    return err({ code: "STAGING_ORIGINS_NOT_CONFIGURED" });
  return ok({ backend: api.value, wallet: rpc.value });
}

export type PortBinding = { port: string; hostIp: string; hostPort: string };
export interface Container {
  id: string;
  imageId: string;
  imageRef: string;
  service: string;
  running: boolean;
  health: string | null;
  startedAt: string;
  restarts: number;
  networkMode: string;
  ports: PortBinding[];
  configFiles: string[];
  environment: string[];
  mounts: Array<{ type: string; name: string; destination: string; writable: boolean }>;
}

/** The Docker formatter returns only these fields, never a full inspect/env dump. */
export function parseContainer(input: unknown): Result<Container, DeployError> {
  if (!record(input) || !containerId(input.id) || !imageId(input.imageId) || typeof input.imageRef !== "string" ||
    !/^[a-zA-Z0-9_./:@+-]+$/.test(input.imageRef) || input.project !== COMPOSE_PROJECT || typeof input.service !== "string" || !/^[a-z][a-z0-9_-]*$/.test(input.service) ||
    typeof input.running !== "boolean" || (input.health !== null && typeof input.health !== "string") ||
    typeof input.startedAt !== "string" || !Number.isFinite(Date.parse(input.startedAt)) ||
    typeof input.restarts !== "number" || !Number.isSafeInteger(input.restarts) || input.restarts < 0 ||
    typeof input.networkMode !== "string" || !Array.isArray(input.ports) ||
    typeof input.configFiles !== "string" || !Array.isArray(input.environment) || !Array.isArray(input.mounts))
    return err({ code: "INVALID_CONTAINER_INSPECTION" });
  const environment = input.environment.filter((item): item is string => typeof item === "string");
  if (input.environment.some(item => item !== null && typeof item !== "string")) return err({ code: "INVALID_CONTAINER_INSPECTION" });
  if (environment.some(item => !["ENV=DEV", "ENV=STAGING", "ENV=PROD", "APP_ENV=dev", "APP_ENV=stage", "APP_ENV=prod"].includes(item)))
    return err({ code: "UNEXPECTED_CONTAINER_ENVIRONMENT_FIELD" });
  const mounts: Container["mounts"] = [];
  for (const mount of input.mounts) {
    if (!record(mount) || typeof mount.Type !== "string" || typeof mount.Destination !== "string" || typeof mount.RW !== "boolean")
      return err({ code: "INVALID_CONTAINER_MOUNTS" });
    mounts.push({ type: mount.Type, name: typeof mount.Name === "string" ? mount.Name : "", destination: mount.Destination, writable: mount.RW });
  }
  const ports: PortBinding[] = [];
  for (const entry of input.ports) {
    // The inspect template terminates its list with null.
    if (entry === null) continue;
    if (!record(entry) || typeof entry.port !== "string" || !record(entry.binding) ||
      typeof entry.binding.HostIp !== "string" || typeof entry.binding.HostPort !== "string") return err({ code: "INVALID_CONTAINER_PORTS" });
    // Docker reports an unspecified address as "" or "0.0.0.0"; both listen on every interface.
    ports.push({ port: entry.port, hostIp: entry.binding.HostIp === "0.0.0.0" ? "" : entry.binding.HostIp, hostPort: entry.binding.HostPort });
  }
  return ok({ id: input.id, imageId: input.imageId, imageRef: input.imageRef, service: input.service,
    running: input.running, health: input.health, startedAt: input.startedAt, restarts: input.restarts,
    networkMode: input.networkMode, ports: ports.sort((left, right) => left.port.localeCompare(right.port) || left.hostIp.localeCompare(right.hostIp)),
    configFiles: input.configFiles.split(",").filter(Boolean), environment, mounts });
}

export type RuntimeProof = { runtime: PublicRuntime; head: { number: string; hash: string }; checkpointHash: string };
export function runtimeProof(input: unknown): Result<RuntimeProof, DeployError> {
  if (!record(input) || input.chainId !== "0x7a69" || input.walletChainId !== "0x7a69" ||
    input.gatewayStatus !== 401 || !record(input.health) || input.health.status !== "ok" || input.health.catalogProtocolVersion !== 1 ||
    !record(input.head) || !hex(input.head.number) || !hash(input.head.hash) || !hash(input.checkpointHash))
    return err({ code: "STAGING_RUNTIME_NOT_READY" });
  const runtime = decodeRuntime(input.runtime);
  if (runtime.kind === "error") return err({ code: "STAGING_RUNTIME_INVALID" });
  return ok({ runtime: runtime.value, head: { number: input.head.number, hash: input.head.hash.toLowerCase() }, checkpointHash: input.checkpointHash.toLowerCase() });
}

export function configPath(value: string): boolean {
  return /^\/opt\/base-stock\/(?:releases\/[a-zA-Z0-9][a-zA-Z0-9._-]*|current)\/(?:deploy\/(?:compose(?:\.stage|\.ingress)?\.yaml|release\.override\.json)|(?:previous|candidate)\.compose\.json)$/.test(value);
}
export function releasePath(value: unknown): value is string {
  return typeof value === "string" && /^\/opt\/base-stock\/releases\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
}

export interface Snapshot {
  current: string;
  containers: { anvil: Container; backend: Container; gateway: Container; ingress: Container };
  binarySha256: string;
  origins: { app: typeof APP_ORIGIN; backend: string; wallet: string };
  authorizedDeployments: string[];
  runtime: PublicRuntime;
  head: { number: string; hash: string };
}
export interface Handoff { version: 1; sourceSha: string; image: string; transaction: string; project: typeof COMPOSE_PROJECT; before: Snapshot }

export function verifyTopology(containers: Container[], requireEnvironment = true): Result<Snapshot["containers"], DeployError> {
  const services = ["anvil", "backend", "gateway", "caddy"];
  const one = (service: string) => containers.filter(container => container.service === service);
  if (services.some(service => one(service).length !== 1)) return err({ code: "AMBIGUOUS_STAGING_CONTAINERS" });
  const [anvil] = one("anvil"); const [backend] = one("backend"); const [gateway] = one("gateway"); const [ingress] = one("caddy");
  if (!anvil || !backend || !gateway || !ingress) return err({ code: "STAGING_CONTAINERS_MISSING" });
  if (!anvil.running || anvil.health !== "healthy" || !backend.running || backend.health !== "healthy" || !gateway.running || !ingress.running)
    return err({ code: "STAGING_CONTAINERS_UNHEALTHY" });
  // Retired Quick Tunnel connectors or any other running sidecar would be unreviewed ingress.
  if (containers.some(container => !services.includes(container.service) && container.running)) return err({ code: "UNREVIEWED_STAGING_CONTAINER" });
  if (ingress.imageRef !== INGRESS_IMAGE) return err({ code: "UNREVIEWED_STAGING_INGRESS" });
  if (JSON.stringify(anvil.ports) !== JSON.stringify(INGRESS_PORTS) || containers.some(container => container !== anvil && container.ports.length !== 0))
    return err({ code: "UNEXPECTED_PUBLIC_CONTAINER_PORT" });
  for (const container of [backend, gateway, ingress]) {
    if (container.networkMode !== "container:" + anvil.id) return err({ code: "SHARED_ANVIL_NAMESPACE_REQUIRED" });
  }
  for (const container of [backend, gateway]) {
    const legacy = container.environment.filter(value => value.startsWith("APP_ENV="));
    const selected = container.environment.filter(value => value.startsWith("ENV="));
    if (legacy.length !== 1 || legacy[0] !== "APP_ENV=stage" || selected.length > 1 ||
      (selected.length === 1 && selected[0] !== "ENV=STAGING") || (requireEnvironment && selected.length !== 1))
      return err({ code: "STAGING_SELECTORS_REQUIRED" });
  }
  const has = (container: Container, name: string, destination: string, writable: boolean) =>
    container.mounts.some(mount => mount.type === "volume" && mount.name === name && mount.destination === destination && mount.writable === writable);
  if (!has(anvil, VOLUMES[0], "/demo", true) || !has(anvil, VOLUMES[2], "/cache", true) ||
    !has(backend, VOLUMES[0], "/demo", false) || !has(backend, VOLUMES[1], "/var/lib/fusion", true) || !has(ingress, VOLUMES[3], "/data", true))
    return err({ code: "PERSISTENT_VOLUME_MAPPING_CHANGED" });
  if ([anvil, backend, gateway, ingress].some(container => container.configFiles.length === 0 || container.configFiles.some(file => !configPath(file))))
    return err({ code: "UNREVIEWED_COMPOSE_CONFIGURATION" });
  return ok({ anvil, backend, gateway, ingress });
}

/**
 * Operator guidance for a refused release. An unhealthy stack is usually a stopped Anvil or dependents
 * left in its old network namespace, which only the manual restart's `recover` reason repairs.
 */
export function refusalHint(error: DeployError): Option<string> {
  if (error.code !== "STAGING_CONTAINERS_UNHEALTHY") return none();
  return some("Staging is unhealthy, so the release did not change it. Run the \"Restart staging Anvil\" workflow from master " +
    "with reason recover; it repairs a stopped Anvil or detached backend, gateway and Caddy, and refuses any other state. " +
    "See docs/architecture/LIGHTSAIL-DEPLOYMENT.md#reason-recover.");
}

/** Only explicitly requested, non-secret bindings are read from host env files. */
export function envLines(text: string, allowed: readonly string[]): Result<Record<string, string>, DeployError> {
  const result: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, separator);
    if (separator < 1 || !allowed.includes(key) || Object.hasOwn(result, key)) return err({ code: "AMBIGUOUS_STAGING_BINDINGS" });
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (/[\r\n\0]/.test(value)) return err({ code: "INVALID_STAGING_BINDING" });
    result[key] = value;
  }
  return ok(result);
}

/** Host env files must agree with the configured origins: the frontend's, and the hostnames Caddy serves. */
export function stageBindings(frontend: Record<string, string>, gateway: Record<string, string>, ingress: Record<string, string>,
  expected: StagingOrigins): Result<Pick<Snapshot, "origins" | "authorizedDeployments">, DeployError> {
  const backend = publicOrigin(frontend.BACKEND_URL), wallet = publicOrigin(frontend.WALLET_RPC_URL);
  if (backend.kind === "error") return backend;
  if (wallet.kind === "error") return wallet;
  if (backend.value !== expected.backend || wallet.value !== expected.wallet ||
    "https://" + ingress.STAGING_API_HOST !== expected.backend || "https://" + ingress.STAGING_RPC_HOST !== expected.wallet)
    return err({ code: "STAGING_INGRESS_BINDINGS_MISMATCH" });
  if (frontend.PUBLIC_APP_ORIGIN !== APP_ORIGIN || gateway.PUBLIC_APP_ORIGIN !== APP_ORIGIN ||
    gateway.VERCEL_OWNER_ID !== VERCEL_TEAM || gateway.VERCEL_PROJECT_ID !== VERCEL_PROJECT || gateway.APP_ENV !== "stage" ||
    new Set([APP_ORIGIN, backend.value, wallet.value]).size !== 3) return err({ code: "STAGING_BINDINGS_MISMATCH" });
  const ids = gateway.STAGE_DEPLOYMENT_IDS?.split(",").map(value => value.trim()) ?? [];
  if (!ids.length || ids.length > 10 || ids.some(id => !deploymentId(id)) || new Set(ids).size !== ids.length)
    return err({ code: "INVALID_STAGE_DEPLOYMENT_ALLOWLIST" });
  return ok({ origins: { app: APP_ORIGIN, backend: backend.value, wallet: wallet.value }, authorizedDeployments: ids });
}

/** Validate artifact boundaries again before any host write. Unknown fields are discarded. */
export function parseHandoff(input: unknown): Result<Handoff, DeployError> {
  if (!record(input) || input.version !== 1 || !revision(input.sourceSha) || !imageDigest(input.image) ||
    !transactionId(input.transaction) || input.project !== COMPOSE_PROJECT || !record(input.before)) return err({ code: "INVALID_STAGING_HANDOFF" });
  const before = input.before;
  if (!releasePath(before.current) || !record(before.containers) ||
    typeof before.binarySha256 !== "string" || !/^[a-f0-9]{64}$/.test(before.binarySha256) || !record(before.origins) ||
    !strings(before.authorizedDeployments) || !before.authorizedDeployments.length || before.authorizedDeployments.some(id => !deploymentId(id)) ||
    !record(before.head) || !hex(before.head.number) || !hash(before.head.hash)) return err({ code: "INVALID_STAGING_HANDOFF" });
  const decoded: Container[] = [];
  for (const item of [before.containers.anvil, before.containers.backend, before.containers.gateway, before.containers.ingress]) {
    if (!record(item) || !Array.isArray(item.mounts) || !Array.isArray(item.ports) || !strings(item.configFiles) || !strings(item.environment))
      return err({ code: "INVALID_STAGING_HANDOFF" });
    const parsed = parseContainer({ ...item, project: COMPOSE_PROJECT, configFiles: item.configFiles.join(","),
      mounts: item.mounts.map(mount => record(mount) ? { Type: mount.type, Name: mount.name, Destination: mount.destination, RW: mount.writable } : null),
      ports: item.ports.map(binding => record(binding) ? { port: binding.port, binding: { HostIp: binding.hostIp, HostPort: binding.hostPort } } : false) });
    if (parsed.kind === "error") return parsed;
    decoded.push(parsed.value);
  }
  // This artifact describes the existing manual release, which may predate ENV forwarding.
  const topology = verifyTopology(decoded, false);
  const runtime = decodeRuntime(before.runtime);
  const backend = publicOrigin(before.origins.backend), wallet = publicOrigin(before.origins.wallet);
  if (topology.kind === "error") return topology;
  if (runtime.kind === "error" || backend.kind === "error" || wallet.kind === "error" || before.origins.app !== APP_ORIGIN ||
    new Set([APP_ORIGIN, backend.kind === "ok" ? backend.value : "", wallet.kind === "ok" ? wallet.value : ""]).size !== 3)
    return err({ code: "INVALID_STAGING_HANDOFF" });
  return ok({ version: 1, sourceSha: input.sourceSha, image: input.image, transaction: input.transaction, project: COMPOSE_PROJECT,
    before: { current: before.current, containers: topology.value, binarySha256: before.binarySha256,
      origins: { app: APP_ORIGIN, backend: backend.value, wallet: wallet.value }, authorizedDeployments: before.authorizedDeployments,
      runtime: runtime.value, head: { number: before.head.number, hash: before.head.hash.toLowerCase() } } });
}

export function preservedRuntime(before: Snapshot, after: Snapshot, checkpointHash: string): Result<void, DeployError> {
  if (before.binarySha256 !== after.binarySha256 || before.runtime.generation !== after.runtime.generation ||
    JSON.stringify(before.runtime.pin) !== JSON.stringify(after.runtime.pin) || before.head.hash !== checkpointHash.toLowerCase() ||
    BigInt(after.head.number) < BigInt(before.head.number)) return err({ code: "FORK_STATE_CHANGED_DURING_RELEASE" });
  for (const previous of [before.containers.anvil, before.containers.ingress]) {
    const current = [after.containers.anvil, after.containers.ingress].find(container => container.id === previous.id);
    if (!current || current.imageId !== previous.imageId || current.startedAt !== previous.startedAt || current.restarts !== previous.restarts)
      return err({ code: "PRESERVED_CONTAINER_CHANGED" });
  }
  if (JSON.stringify(before.origins) !== JSON.stringify(after.origins)) return err({ code: "STAGING_ORIGINS_CHANGED" });
  return ok(undefined);
}

export function candidateAllowlist(before: Snapshot, candidate: string, previous: string): Result<string[], DeployError> {
  if (!deploymentId(candidate) || !deploymentId(previous) || candidate === previous || !before.authorizedDeployments.includes(previous))
    return err({ code: "FRONTEND_ALLOWLIST_HANDOVER_MISMATCH" });
  return ok([previous, candidate]);
}

/** Docker merge override pins Anvil independently from the release being installed. */
export function composeOverride(before: Snapshot, image: string): JsonObject {
  return {
    services: {
      anvil: { image: before.containers.anvil.imageId, pull_policy: "never" },
      backend: { image, pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } },
      gateway: { image, pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } },
    },
    volumes: externalVolumes(),
  };
}

/** Compose volume keys bound to the existing named volumes; Compose never creates or removes them. */
export function externalVolumes(): JsonObject {
  return Object.fromEntries([["chain", VOLUMES[0]], ["catalog", VOLUMES[1]], ["cache", VOLUMES[2]], ["caddy_data", VOLUMES[3]]].map(([key, name]) => [key, { external: true, name }]));
}

export type ReleaseStep = "prepare" | "apply" | "activate" | "finalize" | "verify" | "commit" | "frontend-rollback" | "host-rollback";
export type StepAdapter = (step: ReleaseStep) => Promise<Result<void, DeployError>>;
/** Shared decision contract, also used by failure/recovery integration tests. */
export async function coordinateRelease(step: StepAdapter): Promise<Result<void, DeployError>> {
  let failure: DeployError | undefined;
  for (const operation of ["prepare", "apply", "activate", "finalize", "verify", "commit"] as const) {
    try {
      const result = await step(operation);
      if (result.kind === "error") { failure = result.error; break; }
    } catch { failure = { code: "RELEASE_OPERATION_EXCEPTION", operation }; break; }
  }
  if (!failure) return ok(undefined);
  let recovery: DeployError | undefined;
  for (const operation of ["frontend-rollback", "host-rollback"] as const) {
    try {
      const result = await step(operation);
      if (result.kind === "error") recovery ??= result.error;
    } catch { recovery ??= { code: "RELEASE_RECOVERY_EXCEPTION", operation }; }
  }
  return err(recovery ? { code: "RELEASE_ROLLBACK_FAILED", operation: recovery.code } : failure);
}
