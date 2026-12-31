/** Host I/O for the restart reason `recover` (decisions in staging-anvil-recover-policy.mts):
 * the exit evidence of a stopped Anvil (state A, whose restart then runs in staging-anvil.mts), and the
 * re-attachment of detached dependents to a serving Anvil (state B). State B recreates only the reader
 * and Ponder from the current release's Compose files; it never stops, starts or recreates Anvil. */
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { upstreamSecrets } from "./staging-anvil-env.mjs";
import { parsePhase, recoveryFor, restartDirectory, type AnvilBinary } from "./staging-anvil-policy.mjs";
import { ANVIL_BINARY_PATH, DEPENDENTS, EXIT_LOG_LINES, EXIT_STATE_FORMAT, anvilIdentity, anvilUnchanged, detachedDependents, exitState,
  namespaceReport, reattachTopology, sanitizedLog, stoppedBinary, type ExitState, type ReattachTopology } from "./staging-anvil-recover-policy.mjs";
import { ownerGuard, report, setPhase, type RestartRequest } from "./staging-anvil-transaction.mjs";
import { ACTIVE, bindings, cancellation, compose, containers, deployComposeFiles, lock, proof, publicIngress, type Host } from "./staging-host.mjs";
import { HOST_ROOT, releasePath, shellQuote as q, verifyTopology, type Container, type DeployError } from "./staging-policy.mjs";

/**
 * Read-only and first: the stopped Anvil's exit code, OOM flag, times, restart count and last log lines go to
 * the run evidence before any other check, so they survive a refusal. Log lines leave the host with URLs
 * already replaced and are sanitized again here.
 */
export async function recordExitEvidence(host: Host, request: RestartRequest, anvil: Container): Promise<Result<ExitState, DeployError>> {
  const raw = await host(`docker inspect --format ${q(EXIT_STATE_FORMAT)} ${q(anvil.id)}`, "anvil-exit-state");
  if (raw.kind === "error") return raw;
  const state = exitState(raw.value);
  if (state.kind === "error") return state;
  const logs = await host(`docker logs --tail ${EXIT_LOG_LINES} ${q(anvil.id)} 2>&1 | ` +
    `sed -E ${q("s#[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]]+#[URL]#g")} | cut -c 1-2000`, "anvil-exit-logs", undefined, 60_000);
  if (logs.kind === "error") return logs;
  const secrets = upstreamSecrets(request.env);
  const { status, exitCode, oomKilled, startedAt, finishedAt, restartCount } = state.value;
  // `containerStatus`, not `status`: the evidence line's own status field says it was recorded.
  report("anvil-exit", "recorded", { anvil: anvil.id, containerStatus: status, exitCode, oomKilled, startedAt, finishedAt, restartCount,
    error: sanitizedLog(state.value.error, secrets).join(" "), logs: sanitizedLog(logs.value, secrets) });
  return state;
}

/** What the stopped Anvil will run when started: the host binary, unchanged since that container's last start. */
export async function stoppedAnvilBinary(host: Host, state: ExitState): Promise<Result<AnvilBinary, DeployError>> {
  const changed = await host(`stat -c %Z ${q(ANVIL_BINARY_PATH)}`, "stopped-anvil-binary");
  if (changed.kind === "error") return changed;
  const binary = stoppedBinary(state, changed.value);
  return binary.kind === "error" ? binary : ok({ kind: "stopped", unchangedSinceStart: binary.value.unchangedSinceStart });
}

type Reattachment = { current: string; topology: ReattachTopology };

/** Each container's main process and the inode of its network namespace, read on the host as root. */
async function namespaces(host: Host, ids: string[]) {
  const result = await host(`for id in ${ids.map(q).join(" ")}; do pid=$(docker inspect --format '{{.State.Pid}}' "$id"); ns=none; ` +
    `if test "$pid" -gt 0; then ns=$(readlink "/proc/$pid/ns/net" 2>/dev/null || printf none); fi; printf '%s %s\\n' "$id" "$ns"; done`, "dependent-namespaces");
  return result.kind === "error" ? result : namespaceReport(result.value, ids);
}

const idsOf = (topology: ReattachTopology) => [topology.anvil, topology.reader, topology.ponder].map(container => container.id);
const anvilGuard = (anvil: Container) =>
  `test "$(docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Running}}' ${q(anvil.id)})" = ${q(anvilIdentity(anvil))}\n`;

async function inspectReattach(host: Host, request: RestartRequest): Promise<Result<Reattachment, DeployError>> {
  const identity = await host(`test ! -e ${q(ACTIVE)}\ntest -L ${q(HOST_ROOT + "/current")}\nreadlink -e ${q(HOST_ROOT + "/current")}`, "reattach-identity");
  if (identity.kind === "error") return identity;
  const current = identity.value.trim();
  if (!releasePath(current)) return err({ code: "HOST_RELEASE_IDENTITY_INVALID" });
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = reattachTopology(inspected.value, [deployComposeFiles(current), [current + "/candidate.compose.json"]]);
  if (topology.kind === "error") return topology;
  const found = await namespaces(host, idsOf(topology.value));
  if (found.kind === "error") return found;
  const detached = detachedDependents(topology.value, found.value);
  if (detached.kind === "error") return detached;
  const config = await bindings(host, request.origins);
  if (config.kind === "error") return config;
  report("plan", "ready", { reason: "recover", state: "dependents-detached", detached: detached.value,
    anvil: { id: topology.value.anvil.id, startedAt: topology.value.anvil.startedAt, restarts: topology.value.anvil.restarts } });
  return ok({ current, topology: topology.value });
}

async function begin(host: Host, request: RestartRequest, found: Reattachment): Promise<Result<void, DeployError>> {
  const { context } = request, directory = restartDirectory(context);
  const result = await host(lock(`test ! -e ${q(ACTIVE)}\ntest "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(found.current)}\n` +
    anvilGuard(found.topology.anvil) + `mkdir -m 700 ${q(directory)}\n` + setPhase(context, "preparing") +
    `printf '%s\\n' ${q(context.transaction)} > ${q(ACTIVE)}\n` +
    `printf '%s\\n' recover > ${q(directory + "/reason")}\nprintf '%s\\n' dependents-detached > ${q(directory + "/recover")}\n`), "begin-reattach");
  return result.kind === "error" ? result : ok(undefined);
}

/** Only the reader and Ponder, each with --no-deps so Compose leaves Anvil alone. */
async function reattach(host: Host, request: RestartRequest, found: Reattachment): Promise<Result<void, DeployError>> {
  const { context } = request, deployed = compose(deployComposeFiles(found.current), found.topology.backend.imageId);
  const up = (service: typeof DEPENDENTS[number]) => service === "ponder"
    ? `timeout --signal=TERM --kill-after=15s 630 ${deployed} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 600 ${service}\n`
    : `timeout --signal=TERM --kill-after=15s 120 ${deployed} up -d --no-deps --no-build --pull never --force-recreate ${service}\n`;
  const result = await host(lock(ownerGuard(context) + anvilGuard(found.topology.anvil) + setPhase(context, "starting") +
    DEPENDENTS.map(up).join("") + anvilGuard(found.topology.anvil) + setPhase(context, "started")), "reattach-dependents", undefined, 900_000);
  return result.kind === "error" ? result : ok(undefined);
}

const FATAL = ["ANVIL_CHANGED_DURING_RECOVERY", "RESTARTED_IMAGE_MISMATCH", "DEPENDENTS_NOT_RECREATED"];

/** Same Anvil, new dependents on the same images inside its namespace, backend healthy, both HTTPS origins serving. */
async function verifyOnce(host: Host, request: RestartRequest, found: Reattachment): Promise<Result<void, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value);
  if (topology.kind === "error") return topology;
  const now = topology.value, before = found.topology;
  const { anvil } = now;
  const unchanged = anvilUnchanged(before.anvil, anvil);
  if (unchanged.kind === "error") return unchanged;
  for (const service of ["postgres", "backend", "frontend", "ingress"] as const) {
    if (now[service].id !== before[service].id || now[service].startedAt !== before[service].startedAt ||
      now[service].restarts !== before[service].restarts) return err({ code: "PRESERVED_CONTAINER_CHANGED" });
  }
  if (DEPENDENTS.some(service => now[service].imageId !== before[service].imageId)) return err({ code: "RESTARTED_IMAGE_MISMATCH" });
  if (DEPENDENTS.some(service => now[service].id === before[service].id)) return err({ code: "DEPENDENTS_NOT_RECREATED" });
  const attached = await namespaces(host, idsOf(now));
  if (attached.kind === "error") return attached;
  const detached = detachedDependents(now, attached.value);
  if (detached.kind === "ok") return err({ code: "DEPENDENTS_STILL_DETACHED" });
  if (detached.error.code !== "RECOVER_NOT_NEEDED") return detached;
  const config = await bindings(host, request.origins);
  if (config.kind === "error") return config;
  const runtime = await proof(host, anvil.id);
  if (runtime.kind === "error") return runtime;
  return await publicIngress(host, request.origins, runtime.value.head);
}

async function verify(host: Host, request: RestartRequest, found: Reattachment): Promise<Result<void, DeployError>> {
  let last: DeployError = { code: "RESTART_NOT_READY" };
  const deadline = Date.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 30 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const result = await verifyOnce(host, request, found);
    if (result.kind === "ok" || FATAL.includes(result.error.code)) return result;
    last = result.error;
    await delay(10_000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

/** The release pointer stays where it was: re-attachment changes no configuration. */
async function commit(host: Host, request: RestartRequest, found: Reattachment): Promise<Result<void, DeployError>> {
  const { context } = request;
  const result = await host(lock(ownerGuard(context) + `test "$(cat ${q(restartDirectory(context) + "/phase")})" = started\n` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(found.current)}\n` + anvilGuard(found.topology.anvil) +
    setPhase(context, "committed") + `rm -f ${q(ACTIVE)}`), "commit-reattach");
  return result.kind === "error" ? result : ok(undefined);
}

/** Before the first dependent is recreated the lease is simply released; after that an operator decides. */
async function failed(host: Host, request: RestartRequest, failure: DeployError): Promise<Result<void, DeployError>> {
  report("restart", "failed", { code: failure.code, operation: failure.operation });
  const { context } = request, directory = restartDirectory(context);
  const read = await host(`if test -f ${q(directory + "/phase")}; then cat ${q(directory + "/phase")}; else printf '%s\\n' absent; fi`, "restart-phase");
  if (read.kind === "error") return err({ code: "RESTART_RECOVERY_FAILED", operation: read.error.code });
  let outcome = "absent";
  if (read.value.trim() !== "absent") {
    const phase = parsePhase(read.value);
    if (phase.kind === "error") return err({ code: "RESTART_RECOVERY_FAILED", operation: phase.error.code });
    const recovery = recoveryFor(phase.value, "serving");
    switch (recovery.kind) {
      case "none": outcome = phase.value; break;
      case "retire": {
        const retired = await host(lock(ownerGuard(context) + setPhase(context, "restored") + `rm -f ${q(ACTIVE)}`), "retire-restart");
        if (retired.kind === "error") return err({ code: "RESTART_RECOVERY_FAILED", operation: retired.error.code });
        outcome = "retired";
        break;
      }
      // Re-attachment never stops the originals, so there is nothing to resume: these phases mean an operator decides.
      case "resume-previous": case "leave-stopped": case "manual": {
        const marked = await host(lock(ownerGuard(context) + setPhase(context, "failed")), "mark-restart-failed");
        if (marked.kind === "error") return err({ code: "RESTART_RECOVERY_FAILED", operation: marked.error.code });
        outcome = "manual-recovery-required";
        break;
      }
    }
  }
  report("recovery", outcome);
  return err(failure);
}

/** State B. The caller established that Anvil is serving; everything else is checked here before the lease. */
export async function reattachDependents(host: Host, request: RestartRequest): Promise<Result<void, DeployError>> {
  const inspected = await inspectReattach(host, request);
  if (inspected.kind === "error") return inspected;
  const found = inspected.value;
  for (const [name, run] of [
    ["prepare", () => begin(host, request, found)],
    ["reattach", () => reattach(host, request, found)],
    ["verify", () => verify(host, request, found)],
    ["commit", () => commit(host, request, found)],
  ] as const) {
    report(name, "running");
    let result: Result<void, DeployError>;
    try { result = await run(); } catch { result = err({ code: "RESTART_OPERATION_EXCEPTION", operation: name }); }
    if (result.kind === "error") return await failed(host, request, result.error);
  }
  report("restart", "committed", { reason: "recover", state: "dependents-detached", directory: restartDirectory(request.context),
    anvil: found.topology.anvil.id, anvilStartedAt: found.topology.anvil.startedAt });
  return ok(undefined);
}
