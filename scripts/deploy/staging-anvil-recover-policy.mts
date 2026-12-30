/** Pure decisions for the manual restart reason `recover`. It covers exactly two states:
 * A. Anvil stopped (OOM kill, crash, host reboot): record its exit evidence, then the full restart path starts it.
 * B. Anvil serving, but Ponder or the reader outside its current network namespace: only those two are
 *    recreated, Anvil is never stopped or recreated.
 * The host I/O lives in staging-anvil-recover.mts (state B, evidence) and staging-anvil.mts (state A). */
import { z } from "zod";
import { err, none, ok, some, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";
import { HOST_ROOT, verifyTopology, type Snapshot, type Container, type DeployError } from "./staging-policy.mjs";

/** The reviewed host binary that compose.yaml bind-mounts at /usr/local/bin/anvil (BASE_ANVIL_PATH in compose.env). */
export const ANVIL_BINARY_PATH = `${HOST_ROOT}/bin/anvil`;
export const EXIT_LOG_LINES = 200;
const LOG_LINE_CHARS = 500;
export const DEPENDENTS = ["reader", "ponder"] as const;
export type Dependent = typeof DEPENDENTS[number];

/** Which `recover` state applies, decided from Anvil alone. A running but unhealthy Anvil is neither state. */
export type RecoverMode = { kind: "anvil-stopped"; anvil: Container } | { kind: "anvil-serving"; anvil: Container };

export function recoverMode(containers: Container[]): Result<RecoverMode, DeployError> {
  const [anvil, ...extra] = containers.filter(container => container.service === "anvil");
  if (!anvil || extra.length) return err({ code: "AMBIGUOUS_STAGING_CONTAINERS" });
  if (!anvil.running) return ok({ kind: "anvil-stopped", anvil });
  return anvil.health === "healthy" ? ok({ kind: "anvil-serving", anvil }) : err({ code: "RECOVER_ANVIL_UNHEALTHY" });
}

/** `docker inspect` template for a stopped Anvil: exit facts and the source of its binary mount, nothing else. */
export const EXIT_STATE_FORMAT = '{"status":{{json .State.Status}},"running":{{json .State.Running}},"exitCode":{{json .State.ExitCode}},' +
  '"oomKilled":{{json .State.OOMKilled}},"error":{{json .State.Error}},"startedAt":{{json .State.StartedAt}},' +
  '"finishedAt":{{json .State.FinishedAt}},"restartCount":{{json .RestartCount}},' +
  '"binarySources":[{{range .Mounts}}{{if eq .Destination "/usr/local/bin/anvil"}}{{json .Source}},{{end}}{{end}}null]}';

const timestamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
const exitStateSchema = z.object({
  status: z.string().regex(/^[a-z]+$/),
  running: z.boolean(),
  exitCode: z.number().int(),
  oomKilled: z.boolean(),
  error: z.string(),
  startedAt: timestamp,
  finishedAt: timestamp,
  restartCount: z.number().int().nonnegative(),
  binarySources: z.array(z.string().nullable()).transform(items => items.filter((item): item is string => item !== null)),
});
export type ExitState = z.infer<typeof exitStateSchema>;

export function exitState(output: string): Result<ExitState, DeployError> {
  let raw: unknown;
  try { raw = JSON.parse(output); } catch { return err({ code: "ANVIL_EXIT_EVIDENCE_INVALID" }); }
  const parsed = exitStateSchema.safeParse(raw);
  if (!parsed.success) return err({ code: "ANVIL_EXIT_EVIDENCE_INVALID" });
  return parsed.data.running ? err({ code: "ANVIL_NOT_STOPPED" }) : ok(parsed.data);
}

/**
 * The binary a stopped Anvil will start is the host file it bind-mounts; the copy it ran is gone. The host
 * file must be the reviewed path, and its inode change time (`stat -c %Z`) must not be later than the
 * container's last start, otherwise it may have been replaced since and starting it would be a version change.
 */
export function stoppedBinary(state: ExitState, changedAtOutput: string): Result<{ unchangedSinceStart: boolean }, DeployError> {
  if (state.binarySources.length !== 1 || state.binarySources[0] !== ANVIL_BINARY_PATH) return err({ code: "ANVIL_BINARY_MOUNT_CHANGED" });
  const changedAt = changedAtOutput.trim();
  if (!/^\d{1,12}$/.test(changedAt)) return err({ code: "ANVIL_BINARY_AGE_INVALID" });
  return ok({ unchangedSinceStart: Number(changedAt) <= Math.floor(Date.parse(state.startedAt) / 1000) });
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A token shaped like a provider API key: 16+ URL-safe characters mixing letters and digits, not a hex value. */
const KEY_LIKE = /(?<![A-Za-z0-9_-])(?!(?:0x)?[0-9a-fA-F]+(?![A-Za-z0-9_-]))(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{16,128}(?![A-Za-z0-9_-])/g;

/**
 * Container log text made safe for the uploaded evidence: the known upstream URL and key in every common
 * encoding, then any URL at all (an older key may be in the log) and any key-shaped token, are replaced.
 * Control sequences are stripped; at most the last 200 lines of 500 characters each are kept.
 */
export function sanitizedLog(text: string, secrets: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const secret of secrets.filter(Boolean)) {
    let decoded = secret;
    try { decoded = decodeURIComponent(secret); } catch { /* A literal percent is still redacted as written. */ }
    for (const value of [secret, decoded]) for (const form of [value, encodeURIComponent(value), encodeURI(value), value.replaceAll("/", "\\/")]) variants.add(form);
  }
  let safe = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  for (const value of [...variants].sort((left, right) => right.length - left.length)) safe = safe.replace(new RegExp(escapeRegExp(value), "gi"), "[REDACTED]");
  safe = safe.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>\\]+/g, "[URL]").replace(KEY_LIKE, "[REDACTED]");
  return safe.split(/\r?\n/).filter(line => line.trim()).slice(-EXIT_LOG_LINES).map(line => line.slice(0, LOG_LINE_CHARS));
}

/** State B: a serving Anvil and the fixed-ingress dependents created from the current release. */
export type ReattachTopology = Snapshot["containers"];

/** Only the two private chain clients join Anvil. Their images and configuration still belong to this release. */
export function reattachTopology(containers: Container[], accepted: readonly (readonly string[])[]): Result<ReattachTopology, DeployError> {
  const topology = verifyTopology(containers, "reattach");
  if (topology.kind === "error") return topology;
  const fromCurrent = (container: Container) => accepted.some(files => JSON.stringify(container.configFiles) === JSON.stringify(files));
  if (DEPENDENTS.some(service => !fromCurrent(topology.value[service]))) return err({ code: "RECOVER_CONFIGURATION_MISMATCH" });
  return topology;
}

/** Network namespace of each container's main process: `<id> net:[<inode>]`, or `<id> none` without a process. */
export function namespaceReport(output: string, ids: readonly string[]): Result<Map<string, Option<string>>, DeployError> {
  const report = new Map<string, Option<string>>();
  for (const line of output.trim().split("\n")) {
    const match = /^([a-f0-9]{64}) (?:net:\[(\d+)\]|none)$/.exec(line.trim());
    if (!match?.[1] || report.has(match[1]) || !ids.includes(match[1])) return err({ code: "NAMESPACE_REPORT_INVALID" });
    report.set(match[1], match[2] ? some(match[2]) : none());
  }
  return report.size === ids.length ? ok(report) : err({ code: "NAMESPACE_REPORT_INVALID" });
}

export type Detached = { service: Dependent; id: string; cause: "not-running" | "other-namespace" };

/**
 * Dependents outside Anvil's current namespace. `network_mode: service:anvil` stores Anvil's container ID, so a
 * dependent that joined before Anvil's process restarted still shows `container:<anvil id>` while living in the
 * old namespace; only the namespace inode of the processes tells them apart. A dependent without a process has
 * no namespace and counts as detached. None detached: `recover` is not needed.
 */
export function detachedDependents(topology: ReattachTopology, namespaces: ReadonlyMap<string, Option<string>>): Result<Detached[], DeployError> {
  const anvil = namespaces.get(topology.anvil.id);
  if (!anvil || anvil.kind === "none") return err({ code: "ANVIL_NAMESPACE_UNREADABLE" });
  const detached: Detached[] = [];
  for (const service of DEPENDENTS) {
    const container = topology[service];
    const namespace = namespaces.get(container.id);
    if (!container.running || !namespace || namespace.kind === "none") detached.push({ service, id: container.id, cause: "not-running" });
    else if (namespace.value !== anvil.value) detached.push({ service, id: container.id, cause: "other-namespace" });
  }
  return detached.length ? ok(detached) : err({ code: "RECOVER_NOT_NEEDED" });
}

/** Re-attachment never restarts Anvil: the same container, start time and restart count before and after. */
export function anvilUnchanged(before: Container, after: Container): Result<void, DeployError> {
  return after.id === before.id && after.startedAt === before.startedAt && after.restarts === before.restarts && after.running
    ? ok(undefined) : err({ code: "ANVIL_CHANGED_DURING_RECOVERY" });
}

/** The expected `docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Running}}'` of an untouched Anvil. */
export const anvilIdentity = (anvil: Container) => `${anvil.id} ${anvil.startedAt} ${anvil.restarts} true`;
