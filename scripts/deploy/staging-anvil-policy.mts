/** Pure decisions for the manual staging Anvil restart: context, topology, step planning and verification.
 * The orchestrator (staging-anvil.mts) performs the host I/O; nothing here touches the network or the host. */
import path from "node:path";
import { z } from "zod";
import { err, none, ok, some, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";
import type { PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { HOST_ROOT, VOLUMES, externalVolumes, imageId, revision, transactionId,
  type Container, type DeployError, type JsonObject } from "./staging-policy.mjs";

export const RESTART_REASONS = ["upstream", "config", "version"] as const;
export type RestartReason = typeof RESTART_REASONS[number];
/** Matches stop_grace_period in deploy/compose.yaml: Anvil writes its state file on SIGTERM. */
export const ANVIL_STOP_GRACE_SECONDS = 120;
export const APPLICATION_STOP_GRACE_SECONDS = 90;
export const INGRESS_STOP_GRACE_SECONDS = 30;
/** The retired Quick Tunnel connector image; containers on it are removed by the first restart after cutover. */
export const RETIRED_TUNNEL_IMAGE = "cloudflare/cloudflared@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4";
/** Services start in dependency order; Caddy last, so public HTTPS opens only on a verified chain. */
export const START_ORDER = ["anvil", "backend", "gateway", "caddy"] as const;
export const BACKUP_ROOT = `${HOST_ROOT}/backups`;
/** Same rule as canFundFirstPurchase in scripts/demo/funding.cts: 5 USDC (6 decimals) and some gas. */
const FIRST_PURCHASE_USDC = 5_000_000n;
const ACCOUNT_COUNT = 20;

export interface RestartContext { reason: RestartReason; sha: string; transaction: string; sshConfig: string }

/** The workflow may run only as a manual dispatch from master in this repository. */
export function restartContext(env: Record<string, string | undefined>): Result<RestartContext, DeployError> {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REF !== "refs/heads/master" ||
    env.GITHUB_REPOSITORY !== "0xc0de42/base-stock-maxxing") return err({ code: "MASTER_DISPATCH_REQUIRED" });
  const reason = z.enum(RESTART_REASONS).safeParse(env.RESTART_REASON);
  if (!reason.success) return err({ code: "INVALID_RESTART_REASON" });
  const transaction = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const temporary = env.RUNNER_TEMP, config = env.FUSION_SSH_CONFIG;
  if (!revision(env.GITHUB_SHA) || !transactionId(transaction) || !temporary || !path.isAbsolute(temporary) || !config ||
    !path.resolve(config).startsWith(path.resolve(temporary) + path.sep) || /[\r\n]/.test(config))
    return err({ code: "INVALID_RESTART_CONTEXT" });
  return ok({ reason: reason.data, sha: env.GITHUB_SHA, transaction, sshConfig: path.resolve(config) });
}

export const restartDirectory = (context: Pick<RestartContext, "sha" | "transaction">) => `${HOST_ROOT}/releases/${context.sha}-anvil-${context.transaction}`;
export const backupDirectory = (context: Pick<RestartContext, "transaction">) => `${BACKUP_ROOT}/anvil-${context.transaction}`;

export interface RestartTopology { anvil: Container; backend: Container; gateway: Container; ingress: Option<Container>; retired: Container[] }

/**
 * The runtime before a restart. Unlike a release preflight this accepts the pre-cutover shape (no Caddy,
 * Quick Tunnel connectors, no published ports), because the restart is what installs the fixed ingress.
 */
export function restartTopology(containers: Container[]): Result<RestartTopology, DeployError> {
  const one = (service: string) => containers.filter(container => container.service === service);
  const [anvil, ...extraAnvil] = one("anvil"), [backend, ...extraBackend] = one("backend"), [gateway, ...extraGateway] = one("gateway");
  const caddies = one("caddy");
  if (!anvil || !backend || !gateway || extraAnvil.length || extraBackend.length || extraGateway.length || caddies.length > 1)
    return err({ code: "AMBIGUOUS_STAGING_CONTAINERS" });
  if (!anvil.running || anvil.health !== "healthy" || !backend.running || backend.health !== "healthy" || !gateway.running)
    return err({ code: "STAGING_CONTAINERS_UNHEALTHY" });
  const others = containers.filter(container => !["anvil", "backend", "gateway", "caddy"].includes(container.service));
  const retired = others.filter(container => container.imageRef === RETIRED_TUNNEL_IMAGE);
  if (others.some(container => container.running && container.imageRef !== RETIRED_TUNNEL_IMAGE)) return err({ code: "UNREVIEWED_STAGING_CONTAINER" });
  const [caddy] = caddies;
  for (const container of [backend, gateway, ...caddies, ...retired.filter(item => item.running)]) {
    if (container.networkMode !== "container:" + anvil.id) return err({ code: "SHARED_ANVIL_NAMESPACE_REQUIRED" });
  }
  const has = (container: Container, name: string, destination: string, writable: boolean) =>
    container.mounts.some(mount => mount.type === "volume" && mount.name === name && mount.destination === destination && mount.writable === writable);
  if (!has(anvil, VOLUMES[0], "/demo", true) || !has(anvil, VOLUMES[2], "/cache", true) ||
    !has(backend, VOLUMES[0], "/demo", false) || !has(backend, VOLUMES[1], "/var/lib/fusion", true))
    return err({ code: "PERSISTENT_VOLUME_MAPPING_CHANGED" });
  if (!imageId(backend.imageId) || !imageId(gateway.imageId)) return err({ code: "INVALID_CONTAINER_INSPECTION" });
  return ok({ anvil, backend, gateway, ingress: caddy ? some(caddy) : none(), retired });
}

export type StopStep = { service: string; id: string; graceSeconds: number };
export interface RestartPlan {
  reason: RestartReason;
  /** Image IDs the restarted services run; application images never change in a restart. */
  images: { anvil: string; backend: string; gateway: string };
  /** In order: public ingress, then the applications, so the chain is quiet before Anvil stops. */
  quiesce: StopStep[];
  anvil: StopStep;
  /** Retired Quick Tunnel connectors (running or stopped). */
  retired: string[];
  /** Stopped containers removed, only once the new configuration is in place, before Anvil is recreated:
   * the old applications and ingress join the old Anvil's namespace and must not outlive it. */
  remove: string[];
  changes: { anvilImage: boolean; anvilBinary: boolean; anvilEnv: boolean };
}

export interface PlanInput {
  reason: RestartReason;
  topology: RestartTopology;
  hostBinarySha256: string;
  runningBinarySha256: string;
  currentEnvSha256: string;
  nextEnvSha256: string;
}

/** Each reason must explain the restart: an Anvil version change is never a side effect of an upstream or config restart. */
export function planRestart(input: PlanInput): Result<RestartPlan, DeployError> {
  const { topology } = input;
  if (![input.hostBinarySha256, input.runningBinarySha256, input.currentEnvSha256, input.nextEnvSha256].every(value => /^[a-f0-9]{64}$/.test(value)))
    return err({ code: "INVALID_RESTART_IDENTITY" });
  const anvilImage = input.reason === "version" ? topology.backend.imageId : topology.anvil.imageId;
  const changes = { anvilImage: anvilImage !== topology.anvil.imageId, anvilBinary: input.hostBinarySha256 !== input.runningBinarySha256,
    anvilEnv: input.currentEnvSha256 !== input.nextEnvSha256 };
  switch (input.reason) {
    case "version":
      if (!changes.anvilImage && !changes.anvilBinary) return err({ code: "RESTART_REASON_NOT_APPLICABLE" });
      break;
    case "upstream":
      if (changes.anvilBinary) return err({ code: "UNREVIEWED_ANVIL_VERSION_CHANGE" });
      if (!changes.anvilEnv) return err({ code: "RESTART_REASON_NOT_APPLICABLE" });
      break;
    case "config":
      if (changes.anvilBinary) return err({ code: "UNREVIEWED_ANVIL_VERSION_CHANGE" });
      break;
  }
  const ingress = topology.ingress.kind === "some" ? [topology.ingress.value] : [];
  const step = (container: Container, graceSeconds: number): StopStep => ({ service: container.service, id: container.id, graceSeconds });
  const quiesce = [...ingress, ...topology.retired.filter(container => container.running)].map(container => step(container, INGRESS_STOP_GRACE_SECONDS))
    .concat([step(topology.gateway, APPLICATION_STOP_GRACE_SECONDS), step(topology.backend, APPLICATION_STOP_GRACE_SECONDS)]);
  const retired = topology.retired.map(container => container.id);
  return ok({
    reason: input.reason,
    images: { anvil: anvilImage, backend: topology.backend.imageId, gateway: topology.gateway.imageId },
    quiesce,
    anvil: step(topology.anvil, ANVIL_STOP_GRACE_SECONDS),
    retired,
    remove: [...new Set([...quiesce.map(item => item.id), ...retired])],
    changes,
  });
}

/** Compose merge override for the restarted runtime: pinned local images and the existing named volumes. */
export function restartOverride(images: RestartPlan["images"]): JsonObject {
  const app = (image: string) => ({ image, pull_policy: "never", environment: { ENV: "STAGING", APP_ENV: "stage" } });
  return {
    services: { anvil: { image: images.anvil, pull_policy: "never" }, backend: app(images.backend), gateway: app(images.gateway),
      caddy: { pull_policy: "never" } },
    volumes: externalVolumes(),
  };
}

const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]*)$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(value => value.toLowerCase());
const account = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(value => value.toLowerCase()),
  eth: quantity, usdc: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(value => value.toLowerCase()) });
const anvilStateSchema = z.object({
  chainId: z.literal("0x7a69"),
  head: z.object({ number: quantity, hash }),
  pinHash: hash,
  checkpointHash: hash,
  factoryCodeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  factoryCodeSize: z.number().int().nonnegative(),
  accounts: z.array(account).length(ACCOUNT_COUNT),
});
/** What the Anvil-only probe reports: local chain, pin, deployed factory and the public test accounts. */
export type AnvilState = z.infer<typeof anvilStateSchema>;

export function anvilState(input: unknown): Result<AnvilState, DeployError> {
  const parsed = anvilStateSchema.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ code: "ANVIL_STATE_INVALID" });
}

export const fundedAccounts = (state: AnvilState) =>
  state.accounts.filter(item => BigInt(item.usdc) >= FIRST_PURCHASE_USDC && BigInt(item.eth) > 0n).map(item => item.address);

/** A serving chain: the reviewed fork pin, the deployed factory and at least one wallet able to launch. */
export function chainReady(state: AnvilState, runtime: PublicRuntime): Result<void, DeployError> {
  if (state.pinHash !== runtime.pin.blockHash.toLowerCase()) return err({ code: "FORK_PIN_MISMATCH" });
  if (state.factoryCodeSize === 0) return err({ code: "FACTORY_CODE_MISSING" });
  if (fundedAccounts(state).length === 0) return err({ code: "NO_FUNDED_ACCOUNTS" });
  return ok(undefined);
}

/**
 * The restarted chain continues the stopped one: same pin and factory code, the previous head is still
 * canonical and not ahead of the new head, and every test account balance is unchanged (nothing could
 * write while the applications and ingress were stopped).
 */
export function chainPreserved(before: AnvilState, after: AnvilState): Result<void, DeployError> {
  const continued = chainContinues(before, after);
  if (continued.kind === "error") return continued;
  if (JSON.stringify(after.accounts) !== JSON.stringify(before.accounts)) return err({ code: "FUNDED_ACCOUNTS_CHANGED" });
  return ok(undefined);
}

/** `after` was probed with `before.head.number` as its checkpoint. Balances may differ while the runtime still served. */
export function chainContinues(before: AnvilState, after: AnvilState): Result<void, DeployError> {
  if (after.pinHash !== before.pinHash) return err({ code: "FORK_PIN_MISMATCH" });
  if (after.factoryCodeSize === 0 || after.factoryCodeSha256 !== before.factoryCodeSha256) return err({ code: "FACTORY_CODE_CHANGED" });
  if (BigInt(after.head.number) < BigInt(before.head.number)) return err({ code: "FORK_HEAD_REGRESSED" });
  if (after.checkpointHash !== before.head.hash) return err({ code: "FORK_CHECKPOINT_NOT_CANONICAL" });
  return ok(undefined);
}

/** The backend still serves the same fork generation and deployment after the restart. */
export function runtimePreserved(before: PublicRuntime, after: PublicRuntime): Result<void, DeployError> {
  return before.generation === after.generation && JSON.stringify(before.pin) === JSON.stringify(after.pin)
    ? ok(undefined) : err({ code: "FORK_STATE_CHANGED_DURING_RESTART" });
}

/** `docker inspect` of the stopped Anvil: "<running> <exit code> <oom killed>". Only a clean SIGTERM exit flushed the state. */
export function stopOutcome(output: string): Result<void, DeployError> {
  const match = /^(true|false) (-?\d+) (true|false)$/.exec(output.trim());
  if (!match) return err({ code: "ANVIL_STOP_STATE_INVALID" });
  return match[1] === "false" && ["0", "143"].includes(match[2] ?? "") && match[3] === "false"
    ? ok(undefined) : err({ code: "ANVIL_STOP_NOT_GRACEFUL" });
}

/** Host disk check before copying the chain state and fork cache: "<required bytes> <available bytes>". */
export function backupFits(output: string): Result<void, DeployError> {
  const match = /^(\d+) (\d+)$/.exec(output.trim());
  if (!match?.[1] || !match[2]) return err({ code: "BACKUP_SIZE_INVALID" });
  const required = BigInt(match[1]), available = BigInt(match[2]);
  return available >= required + required / 5n + 1024n ** 3n ? ok(undefined) : err({ code: "BACKUP_SPACE_INSUFFICIENT" });
}

export const RESTART_PHASES = ["preparing", "prepared", "stopping", "stopped", "backed-up", "configured", "starting", "started",
  "committed", "restored", "failed"] as const;
export type RestartPhase = typeof RESTART_PHASES[number];
export type Recovery =
  | { kind: "none" }
  | { kind: "retire" }
  | { kind: "resume-previous"; restoreEnv: boolean }
  | { kind: "manual" };

/**
 * What a failed restart may undo automatically. Until the new containers are created, the stopped originals
 * still exist and can be started again (with the previous anvil.env). After that, an operator decides.
 */
export function recoveryFor(phase: RestartPhase): Recovery {
  switch (phase) {
    case "committed": case "restored": return { kind: "none" };
    case "preparing": case "prepared": return { kind: "retire" };
    case "stopping": case "stopped": case "backed-up": return { kind: "resume-previous", restoreEnv: false };
    case "configured": return { kind: "resume-previous", restoreEnv: true };
    case "starting": case "started": case "failed": return { kind: "manual" };
  }
}

export function parsePhase(value: string): Result<RestartPhase, DeployError> {
  const phase = RESTART_PHASES.find(item => item === value.trim());
  return phase ? ok(phase) : err({ code: "UNKNOWN_RESTART_PHASE" });
}

/** Restarting the stopped originals reverses the stop order: Anvil first, then applications, then ingress. */
export const resumeOrder = (plan: RestartPlan): StopStep[] => [plan.anvil, ...[...plan.quiesce].reverse()];
