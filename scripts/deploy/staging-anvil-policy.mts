/** Pure decisions for the manual staging Anvil restart: context, topology, step planning and verification.
 * The orchestrator (staging-anvil.mts) performs the host I/O; nothing here touches the network or the host. */
import path from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { decodeRuntime, type PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { HOST_ROOT, APPLICATIONS, applicationOverrides, externalVolumes, imageDigest, releasePath, revision, transactionId, verifyTopology, type Snapshot,
  type Container, type DeployError, type JsonObject } from "./staging-policy.mjs";

/** `recover` starts a stopped Anvil or re-attaches detached dependents; staging-anvil-recover-policy.mts decides which. */
export const RESTART_REASONS = ["upstream", "config", "version", "recover", "compact", "cutover"] as const;
export type RestartReason = typeof RESTART_REASONS[number];
/** Matches stop_grace_period in deploy/compose.yaml: Anvil writes its state file on SIGTERM. */
export const ANVIL_STOP_GRACE_SECONDS = 120;
export const APPLICATION_STOP_GRACE_SECONDS = 90;
export const INGRESS_STOP_GRACE_SECONDS = 30;
/** Public HTTPS opens only on a verified chain with a ready application. */
export const START_ORDER = ["anvil", "ponder", "reader", "backend", "frontend", "caddy"] as const;
export const CUTOVER_ROOT = `${HOST_ROOT}/cutover`;
export const BACKUP_ROOT = `${HOST_ROOT}/backups`;
/** Same rule as canFundFirstPurchase in scripts/demo/funding.cts: 5 USDC (6 decimals) and some gas. */
const FIRST_PURCHASE_USDC = 5_000_000n;
const ACCOUNT_COUNT = 20;

export interface RestartContext { reason: RestartReason; sha: string; transaction: string; sshConfig: string }

/** The workflow may run only as a manual dispatch from master in this repository. */
export function restartContext(env: Record<string, string | undefined>): Result<RestartContext, DeployError> {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REF !== "refs/heads/master" ||
    env.GITHUB_REPOSITORY !== "investifi/base-stock-maxxing") return err({ code: "MASTER_DISPATCH_REQUIRED" });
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

export type RestartTopology = Snapshot["containers"];

export function restartTopology(containers: Container[]): Result<RestartTopology, DeployError> {
  return verifyTopology(containers);
}

export function stoppedTopology(containers: Container[]): Result<RestartTopology, DeployError> {
  return verifyTopology(containers, "anvil-stopped");
}

export type StopStep = { service: string; id: string; graceSeconds: number };
/** Whether the restart begins from a serving runtime or from a stopped Anvil (reason `recover`). */
export type RestartOrigin = "serving" | "anvil-stopped" | "cutover";
export interface RestartPlan {
  reason: RestartReason;
  origin: RestartOrigin;
  /** The application workers and API run one matching image. */
  images: { anvil: string; backend: string };
  /** In order: public ingress, then the applications, so the chain is quiet before Anvil stops. */
  quiesce: StopStep[];
  anvil: StopStep;
  /** Stopped containers removed, only once the new configuration is in place, before Anvil is recreated:
   * the private workers must leave the old Anvil namespace before it can be replaced. */
  remove: string[];
  changes: { anvilImage: boolean; anvilBinary: boolean; anvilEnv: boolean };
}

/**
 * What Anvil runs. A running Anvil is hashed inside its container. A stopped one has no observable binary
 * (it is a bind mount of the host file, re-resolved on start), so only "the host file is unchanged since
 * that container last started" can be established (staging-anvil-recover-policy.mts, stoppedBinary).
 */
export type AnvilBinary = { kind: "running"; sha256: string } | { kind: "stopped"; unchangedSinceStart: boolean };

export interface PlanInput {
  reason: RestartReason;
  topology: RestartTopology;
  hostBinarySha256: string;
  anvilBinary: AnvilBinary;
  currentEnvSha256: string;
  nextEnvSha256: string;
}

/** Each reason must explain the restart: an Anvil version change is never a side effect of an upstream, config or recover restart. */
export function planRestart(input: PlanInput): Result<RestartPlan, DeployError> {
  const { topology, anvilBinary: binary } = input;
  if (![input.hostBinarySha256, input.currentEnvSha256, input.nextEnvSha256, ...(binary.kind === "running" ? [binary.sha256] : [])]
    .every(value => /^[a-f0-9]{64}$/.test(value)))
    return err({ code: "INVALID_RESTART_IDENTITY" });
  const anvilImage = input.reason === "version" ? topology.backend.imageId : topology.anvil.imageId;
  const changes = { anvilImage: anvilImage !== topology.anvil.imageId,
    anvilBinary: binary.kind === "running" ? input.hostBinarySha256 !== binary.sha256 : !binary.unchangedSinceStart,
    anvilEnv: input.currentEnvSha256 !== input.nextEnvSha256 };
  // Only `recover` starts from a stopped Anvil; the other reasons need the serving runtime they compare against.
  if ((input.reason === "recover") !== (binary.kind === "stopped")) return err({ code: "RESTART_REASON_NOT_APPLICABLE" });
  switch (input.reason) {
    case "cutover": return err({ code: "CUTOVER_REQUIRES_OFFLINE_CHECKPOINT" });
    case "recover":
      if (changes.anvilBinary) return err({ code: "UNREVIEWED_ANVIL_VERSION_CHANGE" });
      break;
    case "version":
      if (!changes.anvilImage && !changes.anvilBinary) return err({ code: "RESTART_REASON_NOT_APPLICABLE" });
      break;
    case "upstream":
      if (changes.anvilBinary) return err({ code: "UNREVIEWED_ANVIL_VERSION_CHANGE" });
      if (!changes.anvilEnv) return err({ code: "RESTART_REASON_NOT_APPLICABLE" });
      break;
    case "compact":
      if (changes.anvilBinary) return err({ code: "UNREVIEWED_ANVIL_VERSION_CHANGE" });
      if (changes.anvilEnv) return err({ code: "COMPACTION_REQUIRES_UNCHANGED_ENV" });
      break;
    case "config":
      if (changes.anvilBinary) return err({ code: "UNREVIEWED_ANVIL_VERSION_CHANGE" });
      break;
  }
  const step = (container: Container, graceSeconds: number): StopStep => ({ service: container.service, id: container.id, graceSeconds });
  const quiesce = [step(topology.ingress, INGRESS_STOP_GRACE_SECONDS),
    ...[...APPLICATIONS].reverse().map(service => step(topology[service], APPLICATION_STOP_GRACE_SECONDS))];
  return ok({
    reason: input.reason,
    origin: binary.kind === "running" ? "serving" : "anvil-stopped",
    images: { anvil: anvilImage, backend: topology.backend.imageId },
    quiesce,
    anvil: step(topology.anvil, ANVIL_STOP_GRACE_SECONDS),
    remove: quiesce.map(item => item.id),
    changes,
  });
}

/** Compose merge override for the restarted runtime: pinned local images and the existing named volumes. */
export function restartOverride(images: RestartPlan["images"], release: string): JsonObject {
  return {
    services: { anvil: { image: images.anvil, pull_policy: "never" }, ...applicationOverrides(images.backend, release), caddy: { pull_policy: "never" } },
    volumes: externalVolumes(),
  };
}

const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]*)$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(value => value.toLowerCase());
const account = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(value => value.toLowerCase()),
  eth: quantity, usdc: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform(value => value.toLowerCase()) });
export const anvilStateSchema = z.object({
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

export interface CutoverProof { runtime: PublicRuntime; state: AnvilState; indexGeneration: string; image: string }

const cutover = z.strictObject({
  sourceSha: z.string().refine(revision),
  current: z.string().refine(releasePath),
  image: z.string().refine(imageDigest),
  binarySha256: z.string().regex(/^[a-f0-9]{64}$/),
  indexGeneration: z.string().regex(/^g[a-f0-9]{1,37}$/),
  runtime: z.unknown(),
  state: anvilStateSchema,
});

/** The first switch cannot infer a baseline from the new application. Require independently recorded evidence. */
export function cutoverProof(input: unknown, sha: string, current: string, binary: string): Result<CutoverProof, DeployError> {
  const parsed = cutover.safeParse(input);
  const invalid = err({ code: "INVALID_CUTOVER_CHECKPOINT" });
  if (!parsed.success || parsed.data.sourceSha !== sha || parsed.data.current !== current || parsed.data.binarySha256 !== binary) return invalid;
  const { state, image, indexGeneration } = parsed.data;
  const runtime = decodeRuntime(parsed.data.runtime);
  if (runtime.kind === "error" || runtime.value.manifest.executionVersion !== 5 || state.head.hash !== state.checkpointHash ||
    runtime.value.manifest.routePolicyVersion === undefined || BigInt(state.head.number) < runtime.value.manifest.deploymentBlock || chainReady(state, runtime.value).kind === "error") return invalid;
  return ok({ runtime: runtime.value, state, image, indexGeneration });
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

/** Preflight for all archived volumes and the PostgreSQL dump: "<required bytes> <available bytes>". */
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
  | { kind: "resume-previous" }
  | { kind: "leave-stopped"; restoreEnv: boolean }
  | { kind: "manual" };

/** Before stopping Anvil, dependents can resume against the same instance. A stopped node
 * requires fresh instance evidence and a new generation before ingress can be reopened. */
export function recoveryFor(phase: RestartPhase, origin: RestartOrigin): Recovery {
  switch (phase) {
    case "committed": case "restored": return { kind: "none" };
    case "preparing": case "prepared": return { kind: "retire" };
    case "stopping": return origin === "serving" ? { kind: "resume-previous" } : { kind: "leave-stopped", restoreEnv: false };
    case "stopped": case "backed-up": return origin === "serving" ? { kind: "manual" } : { kind: "leave-stopped", restoreEnv: false };
    case "configured": return origin === "serving" ? { kind: "manual" } : { kind: "leave-stopped", restoreEnv: true };
    case "starting": case "started": case "failed": return { kind: "manual" };
  }
}

export function parsePhase(value: string): Result<RestartPhase, DeployError> {
  const phase = RESTART_PHASES.find(item => item === value.trim());
  return phase ? ok(phase) : err({ code: "UNKNOWN_RESTART_PHASE" });
}

/** Quiescence failed while the original Anvil is still serving. Reopen ingress last. */
export const resumeOrder = (plan: RestartPlan): StopStep[] => [...plan.quiesce].reverse();
