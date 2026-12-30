#!/usr/bin/env node
/** Manual staging Anvil restart (workflow staging-anvil.yml). The only writer of the host's anvil.env.
 * Sequence: inspect -> prepare -> quiesce ingress/applications -> stop Anvil -> back up -> write anvil.env ->
 * start Anvil, reader, Ponder, Fusion and Caddy -> verify -> commit. Decisions live in staging-anvil-policy.mts.
 * Reason `recover` records a stopped Anvil's exit evidence and then takes this path from the stopped state,
 * or re-attaches detached dependents to a serving Anvil (staging-anvil-recover.mts). */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import type { PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { ANVIL_ENV_PATH, UPSTREAM_SECRET, anvilEnvInstallCommand, parseUpstream, renderAnvilEnv } from "./staging-anvil-env.mjs";
import { APPLICATIONS, INGRESS_IMAGE, HOST_ROOT, VOLUMES, configuredOrigins, databaseReady, imageId, releasePath, shellQuote as q, verifyTopology, volume,
  type Container, type DeployError } from "./staging-policy.mjs";
import { ACTIVE, ROOT_ENV, bindings, cancelOperations, cancellation, command, compose, containers, deployComposeFiles, hostAdapter, jsonCommand, lock,
  proof, publicIngress, writeRemote, type Host } from "./staging-host.mjs";
import { CUTOVER_ROOT, START_ORDER, anvilState, cutoverProof, backupDirectory, backupFits, chainContinues, chainPreserved, chainReady, parsePhase, planRestart, recoveryFor,
  restartContext, restartDirectory, restartOverride, restartTopology, resumeOrder, runtimePreserved, stopOutcome, stoppedTopology,
  type AnvilBinary, type AnvilState, type RestartContext, type RestartPlan } from "./staging-anvil-policy.mjs";
import { recoverMode, type ExitState } from "./staging-anvil-recover-policy.mjs";
import { reattachDependents, recordExitEvidence, stoppedAnvilBinary } from "./staging-anvil-recover.mjs";
import { SOURCE_FILES, ownerGuard, report, setPhase, type RestartRequest } from "./staging-anvil-transaction.mjs";

export { SOURCE_FILES, type RestartRequest };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const restartCompose = (context: RestartContext, plan: Transition["plan"]) => compose(deployComposeFiles(restartDirectory(context)), plan.images.backend);
const volumePath = (name: string) => `$(docker volume inspect --format ${q("{{.Mountpoint}}")} ${q(name)})`;
/** PostgreSQL is sized with these volumes but backed up separately using pg_dumpall. */
const ARCHIVE_VOLUMES = ["chain", "cache", "identity", "operations"] as const;
const archiveMounts = ARCHIVE_VOLUMES.map(key => `${key}=${volumePath(volume(key))}\n`).join("");

/** Read-only: chain, head, pin block, factory code and the 20 public test accounts, from Anvil's own port. */
function anvilProbeSource(runtime: PublicRuntime, checkpoint: string): string {
  const pin = "0x" + runtime.pin.blockNumber.toString(16);
  return `const rpc = async (method, params) => { const r = await fetch('http://127.0.0.1:8545', { method: 'POST', redirect: 'error', headers: {'content-type':'application/json'}, body: JSON.stringify({jsonrpc:'2.0',id:1,method,params}), signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('probe'); const x = await r.json(); if (x.error || x.id !== 1) throw new Error('probe'); return x.result; };
(async () => { try {
 const chainId = await rpc('eth_chainId', []);
 const head = await rpc('eth_getBlockByNumber', ['latest', false]);
 const pin = await rpc('eth_getBlockByNumber', [${JSON.stringify(pin)}, false]);
 const checkpoint = await rpc('eth_getBlockByNumber', [${JSON.stringify(checkpoint)}, false]);
 const code = await rpc('eth_getCode', [${JSON.stringify(runtime.manifest.contracts.factory)}, 'latest']);
 const accounts = [];
 for (const address of (await rpc('eth_accounts', [])).slice(0, 20)) {
  const eth = await rpc('eth_getBalance', [address, 'latest']);
  const usdc = await rpc('eth_call', [{ to: ${JSON.stringify(runtime.manifest.settlementToken)}, data: '0x70a08231' + address.slice(2).toLowerCase().padStart(64, '0') }, 'latest']);
  accounts.push({ address, eth, usdc });
 }
 console.log(JSON.stringify({ chainId, head: { number: head.number, hash: head.hash }, pinHash: pin.hash, checkpointHash: checkpoint.hash,
  factoryCodeSha256: require('node:crypto').createHash('sha256').update(code).digest('hex'), factoryCodeSize: (code.length - 2) / 2, accounts }));
} catch { process.exitCode = 1; } })();`;
}

async function probeAnvil(host: Host, anvil: string, runtime: PublicRuntime, checkpoint: string): Promise<Result<AnvilState, DeployError>> {
  const raw = await jsonCommand(host, `docker exec ${q(anvil)} node --input-type=commonjs -e ${q(anvilProbeSource(runtime, checkpoint))}`, "anvil-state");
  return raw.kind === "error" ? raw : anvilState(raw.value);
}

/** Retries a read-only readiness probe; containers report healthy before every listener answers. */
async function untilReady<T>(run: () => Promise<Result<T, DeployError>>, fallback: DeployError): Promise<Result<T, DeployError>> {
  let last: Result<T, DeployError> = err(fallback);
  for (let attempt = 0; attempt < 12; attempt++) {
    last = await run();
    if (last.kind === "ok" || cancellation.signal.aborted) return last;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return last;
}

/** Polls Anvil's own probe until it answers; the container is healthy only after its archive preflight and state load. */
const probeUntilReady = (host: Host, anvil: string, runtime: PublicRuntime, checkpoint: string) =>
  untilReady(() => probeAnvil(host, anvil, runtime, checkpoint), { code: "ANVIL_NOT_READY" });

/** Where a restart begins: a serving runtime, or (reason `recover`) a stopped Anvil whose exit evidence is recorded. */
type Start = { kind: "serving" } | { kind: "anvil-stopped"; anvil: Container; exit: ExitState };
/** A serving runtime was proven and probed before anything changed; a stopped Anvil has nothing to probe. */
type Origin = { kind: "serving"; runtime: PublicRuntime; before: AnvilState } | { kind: "anvil-stopped" };
type Environment = { current: string; hostBinary: string; currentEnv: string; database: Container; authorizedDeployments: string[]; indexGeneration: string };
type Inspection = Environment & { plan: RestartPlan; origin: Origin };
type Cutover = Environment & {
  plan: { origin: "cutover"; images: RestartPlan["images"]; remove: [] };
  checkpoint: Started;
  digest: string;
};
type Transition = Inspection | Cutover;
/** The runtime the verification compares against, and the quiet chain state the restarted Anvil continues. */
type Started = { runtime: PublicRuntime; baseline: AnvilState };

async function runningBinary(host: Host, anvil: Container): Promise<Result<AnvilBinary, DeployError>> {
  const running = await host(`docker exec ${q(anvil.id)} node -e ${q("process.stdout.write(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('/usr/local/bin/anvil')).digest('hex'))")}`, "running-anvil-binary");
  return running.kind === "error" ? running : ok({ kind: "running", sha256: running.value.trim() });
}

async function inspect(host: Host, request: RestartRequest, start: Start): Promise<Result<Transition, DeployError>> {
  const identity = await host(`test ! -e ${q(ACTIVE)}\ndocker volume inspect ${VOLUMES.map(q).join(" ")} >/dev/null\n` +
    `test -f ${q(ROOT_ENV + "/compose.env")}\ntest -f ${q(ANVIL_ENV_PATH)}\ntest -x ${q(HOST_ROOT + "/bin/anvil")}\n` +
    `test -L ${q(HOST_ROOT + "/current")}\nreadlink -e ${q(HOST_ROOT + "/current")}\n` +
    `sha256sum ${q(HOST_ROOT + "/bin/anvil")} | cut -d ' ' -f 1\nsha256sum ${q(ANVIL_ENV_PATH)} | cut -d ' ' -f 1`, "host-identity");
  if (identity.kind === "error") return identity;
  const [current, hostBinary, currentEnv, ...extra] = identity.value.trim().split("\n");
  if (extra.length || !releasePath(current) || !hostBinary || !currentEnv) return err({ code: "HOST_RELEASE_IDENTITY_INVALID" });
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const config = await bindings(host, request.origins);
  if (config.kind === "error") return config;
  const { authorizedDeployments } = config.value;
  const space = await host(archiveMounts + `db=${volumePath(volume("postgres_data"))}\n` +
    `required=$(du -sb --total ${ARCHIVE_VOLUMES.map(key => `"$${key}"`).join(" ")} "$db" | tail -n 1 | cut -f 1)\n` +
    `available=$(df -B1 --output=avail ${q(HOST_ROOT)} | tail -n 1 | tr -d ' ')\n` +
    `printf '%s %s\\n' "$required" "$available"`, "backup-space");
  if (space.kind === "error") return space;
  const fits = backupFits(space.value);
  if (fits.kind === "error") return fits;
  if (request.context.reason === "cutover") {
    const [database, ...others] = inspected.value;
    if (!database || others.length || !databaseReady(database)) return err({ code: "OFFLINE_CUTOVER_REQUIRED" });
    const evidence = await jsonCommand(host, cutoverGuard() + "cat checkpoint.json", "cutover-checkpoint");
    if (evidence.kind === "error") return evidence;
    const checked = cutoverProof(evidence.value, request.context.sha, current, hostBinary);
    if (checked.kind === "error") return checked;
    const { runtime, state, image, indexGeneration } = checked.value;
    const local = await host(`test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' ${q(image)})" = ${q(request.context.sha)}\n` +
      `docker image inspect --format '{{.Id}}' ${q(image)}`, "cutover-image");
    if (local.kind === "error") return local;
    const id = local.value.trim();
    if (!imageId(id)) return err({ code: "CUTOVER_IMAGE_INVALID" });
    return ok({ current, hostBinary, currentEnv, database, indexGeneration, authorizedDeployments, digest: image,
      checkpoint: { runtime, baseline: state }, plan: { origin: "cutover", images: { anvil: id, backend: id }, remove: [] } });
  }
  const topology = start.kind === "serving" ? restartTopology(inspected.value) : stoppedTopology(inspected.value);
  if (topology.kind === "error") return topology;
  if (start.kind === "anvil-stopped" && topology.value.anvil.id !== start.anvil.id) return err({ code: "RECOVER_STATE_CHANGED" });
  const binary = start.kind === "serving" ? await runningBinary(host, topology.value.anvil) : await stoppedAnvilBinary(host, start.exit);
  if (binary.kind === "error") return binary;
  let origin: Origin = { kind: "anvil-stopped" };
  if (start.kind === "serving") {
    const runtime = await proof(host, topology.value.anvil.id);
    if (runtime.kind === "error") return runtime;
    const before = await probeAnvil(host, topology.value.anvil.id, runtime.value.runtime, "latest");
    if (before.kind === "error") return before;
    const ready = chainReady(before.value, runtime.value.runtime);
    if (ready.kind === "error") return ready;
    origin = { kind: "serving", runtime: runtime.value.runtime, before: before.value };
  }
  const plan = planRestart({ reason: request.context.reason, topology: topology.value, hostBinarySha256: hostBinary,
    anvilBinary: binary.value, currentEnvSha256: currentEnv, nextEnvSha256: sha256(request.env.secretContents) });
  if (plan.kind === "error") return plan;
  // A restarted node has a new instance. Rebuild the index and observation scope independently.
  const indexGeneration = "g" + sha256(request.context.transaction).slice(0, 16);
  return ok({ current, hostBinary, currentEnv, database: topology.value.postgres, authorizedDeployments, indexGeneration, plan: plan.value, origin });
}

function cutoverGuard(): string {
  return `cd ${q(CUTOVER_ROOT)}\ntest "$(stat -c '%u:%g:%a' .)" = 0:0:700\n` +
    `for file in checkpoint.json legacy.tar SHA256SUMS; do test -f "$file"; test "$(stat -c '%u:%g:%a' "$file")" = 0:0:600; done\n` +
    `test "$(sha256sum checkpoint.json legacy.tar)" = "$(cat SHA256SUMS)"\n` +
    `tar -tf legacy.tar deploy/Caddyfile deploy/compose.yaml env/stage/compose.env env/stage/anvil.env chain.tar cache.tar >/dev/null\n`;
}

async function prepare(host: Host, request: RestartRequest, found: Transition): Promise<Result<void, DeployError>> {
  const { context } = request, directory = restartDirectory(context), backup = backupDirectory(context);
  const begin = await host(lock(`test ! -e ${q(ACTIVE)}\ntest "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(found.current)}\n` +
    `mkdir -m 700 ${q(directory)}\nmkdir -m 700 ${q(directory + "/deploy")}\n` + setPhase(context, "preparing") +
    `printf '%s\\n' ${q(context.transaction)} > ${q(ACTIVE)}\n` +
    `printf '%s\\n' ${q(context.reason)} > ${q(directory + "/reason")}\n` +
    `ln -s ${q(HOST_ROOT + "/env")} ${q(directory + "/deploy/env")}\n` +
    `mkdir -p -m 700 ${q(path.posix.dirname(backup))}\nmkdir -m 700 ${q(backup)}\n` +
    ("digest" in found
      ? `printf '%s\\n' ${q(found.digest)} > ${q(directory + "/image")}\n`
      : `for file in frontend.json image; do if test -f ${q(found.current)}/"$file"; then cp -p ${q(found.current)}/"$file" ${q(directory)}/"$file"; fi; done\n`)), "begin-restart");
  if (begin.kind === "error") return begin;
  for (const filename of SOURCE_FILES) {
    const written = await writeRemote(host, `${directory}/deploy/${filename}`, request.sources[filename], "upload-compose");
    if (written.kind === "error") return written;
  }
  const override = await writeRemote(host, `${directory}/deploy/release.override.json`, JSON.stringify(restartOverride(found.plan.images)) + "\n", "upload-compose");
  if (override.kind === "error") return override;
  const images = [found.plan.images.anvil, found.plan.images.backend, INGRESS_IMAGE];
  const ready = await host(lock(ownerGuard(context) +
    `timeout --signal=TERM --kill-after=15s 300 docker pull ${q(INGRESS_IMAGE)} >/dev/null\n` +
    `docker image inspect ${images.map(q).join(" ")} >/dev/null\n` +
    `${restartCompose(context, found.plan)} config --quiet\n` + setPhase(context, "prepared")), "prepare-restart", undefined, 400_000);
  return ready.kind === "error" ? ready : ok(undefined);
}

/** Ingress first, then the applications. From a stopped Anvil they may already be stopped, which `docker stop` accepts. */
async function stopDependents(host: Host, request: RestartRequest, found: Inspection): Promise<Result<void, DeployError>> {
  const stopped = await host(lock(ownerGuard(request.context) + setPhase(request.context, "stopping") +
    found.plan.quiesce.map(step => `docker stop --time ${step.graceSeconds} ${q(step.id)} >/dev/null\n`).join("")), "quiesce-runtime", undefined, 400_000);
  return stopped.kind === "error" ? stopped : ok(undefined);
}

/** Close public ingress and stop the applications, so nothing writes to the chain while it is captured and stopped. */
async function quiesce(host: Host, request: RestartRequest, found: Inspection, origin: Extract<Origin, { kind: "serving" }>): Promise<Result<AnvilState, DeployError>> {
  const stopped = await stopDependents(host, request, found);
  if (stopped.kind === "error") return stopped;
  const baseline = await probeAnvil(host, found.plan.anvil.id, origin.runtime, origin.before.head.number);
  if (baseline.kind === "error") return baseline;
  const ready = chainReady(baseline.value, origin.runtime);
  if (ready.kind === "error") return ready;
  // Nothing may have rewound between the serving inspection and this quiet capture.
  const continued = chainContinues(origin.before, baseline.value);
  return continued.kind === "error" ? continued : baseline;
}

async function stopAnvil(host: Host, request: RestartRequest, found: Inspection): Promise<Result<void, DeployError>> {
  const { anvil } = found.plan;
  const result = await host(lock(ownerGuard(request.context) + setPhase(request.context, "stopped") +
    `docker stop --time ${anvil.graceSeconds} ${q(anvil.id)} >/dev/null\n` +
    `docker inspect --format ${q("{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}")} ${q(anvil.id)}`), "stop-anvil", undefined, 300_000);
  return result.kind === "error" ? result : stopOutcome(result.value);
}

/** Reason `recover` never stops Anvil: it must still be the stopped container that was inspected. */
async function confirmStopped(host: Host, request: RestartRequest, found: Inspection): Promise<Result<void, DeployError>> {
  const result = await host(lock(ownerGuard(request.context) +
    `test "$(docker inspect --format ${q("{{.State.Running}}")} ${q(found.plan.anvil.id)})" = false\n` + setPhase(request.context, "stopped")), "confirm-anvil-stopped");
  return result.kind === "error" ? result : ok(undefined);
}

/** Quiescent volumes, the two role settings we can change, and the matching database including role grants. */
async function backup(host: Host, request: RestartRequest, found: Transition): Promise<Result<void, DeployError>> {
  const target = backupDirectory(request.context);
  // Preserve the launcher's pending receipt, even if truncated. List entries explicitly so
  // tar cannot descend into a directory again and pick up an excluded Unix socket.
  const archives = ARCHIVE_VOLUMES.map(key =>
    `(cd "$${key}" && find . ! -type s -print0 | tar --null --no-recursion -cf - -T -) > ${key}.tar\n`).join("");
  const archiveFiles = ARCHIVE_VOLUMES.map(key => `${key}.tar`).join(" ");
  const result = await host(lock(ownerGuard(request.context) +
    ("checkpoint" in found ? cutoverGuard() + `cp -p checkpoint.json ${q(target)}\ncp -p SHA256SUMS ${q(target + "/cutover.sha256")}\n` : "") +
    archiveMounts +
    `for file in chain/state.json chain/mnemonic fork.json indexed.json; do test -s "$chain/$file"; done\n` +
    `cp -p ${q(ANVIL_ENV_PATH)} ${q(ROOT_ENV + "/compose.env")} ${q(target)}\ncd ${q(target)}\n` +
    archives +
    `docker exec --user postgres ${q(found.database.id)} pg_dumpall --clean --if-exists > postgres.sql\ntest -s postgres.sql\n` +
    `chmod 600 ./*\nsha256sum anvil.env compose.env ${archiveFiles} postgres.sql > SHA256SUMS\nchmod 600 SHA256SUMS\n` +
    `sha256sum -c SHA256SUMS >/dev/null\n` +
    setPhase(request.context, "backed-up")), "backup-anvil-state", undefined, 1_800_000);
  return result.kind === "error" ? result : ok(undefined);
}

/** The upstream key travels only on stdin, never in argv, output or logs. */
async function configure(host: Host, request: RestartRequest, found: Transition): Promise<Result<void, DeployError>> {
  const generation = found.indexGeneration;
  const file = q(ROOT_ENV + "/compose.env");
  const update = `awk -v generation=${q(generation)} ` +
    q('/^INDEX_GENERATION_ID=/ { print "INDEX_GENERATION_ID=" generation; ids++; next } ' +
      '/^DATABASE_SCHEMA=/ { print "DATABASE_SCHEMA=ponder_" generation; schemas++; next } ' +
      '{ print } END { if (ids != 1 || schemas != 1) exit 1 }') + ` ${file} > ${file}.next\n` +
    `chmod 600 ${file}.next\nmv -Tf ${file}.next ${file}\n`;
  const installed = await host(lock(ownerGuard(request.context) + setPhase(request.context, "configured") +
    `test "$(sha256sum ${q(ANVIL_ENV_PATH)} | cut -d ' ' -f 1)" = ${q(found.currentEnv)}\n` +
    ("checkpoint" in found ? `grep -Fx ${q("INDEX_GENERATION_ID=" + generation)} ${file} >/dev/null\n` +
      `grep -Fx ${q("DATABASE_SCHEMA=ponder_" + generation)} ${file} >/dev/null\n` : update) +
    anvilEnvInstallCommand() + `sha256sum ${q(ANVIL_ENV_PATH)} | cut -d ' ' -f 1`), "install-anvil-env", request.env.secretContents);
  if (installed.kind === "error") return installed;
  return installed.value.trim() === sha256(request.env.secretContents) ? ok(undefined) : err({ code: "ANVIL_ENV_INSTALL_MISMATCH" });
}

const up = (deployed: string, service: (typeof START_ORDER)[number]) => service === "anvil" || service === "backend" || service === "ponder"
  ? `timeout --signal=TERM --kill-after=15s 630 ${deployed} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 600 ${service}\n`
  : `timeout --signal=TERM --kill-after=15s 120 ${deployed} up -d --no-deps --no-build --pull never --force-recreate ${service}\n`;

/** Removes the stopped old containers (they belong to the old Anvil's namespace) and recreates Anvil alone. */
async function startAnvilAlone(host: Host, request: RestartRequest, found: Transition): Promise<Result<Container, DeployError>> {
  const { context } = request;
  const deployed = restartCompose(context, found.plan);
  const anvil = await host(lock(ownerGuard(context) +
    `test "$(sha256sum ${q(HOST_ROOT + "/bin/anvil")} | cut -d ' ' -f 1)" = ${q(found.hostBinary)}\n` +
    ("checkpoint" in found ? `test "$(docker container ls -aq --no-trunc --filter label=com.docker.compose.project=fusion-lightsail)" = ${q(found.database.id)}\n` : "") +
    setPhase(context, "starting") +
    `${deployed} --profile jobs run --rm --no-deps -T permissions\n` +
    `${deployed} --profile jobs run --rm --no-deps -T migrate\n` +
    found.plan.remove.map(id => `docker rm ${q(id)} >/dev/null\n`).join("") + up(deployed, "anvil")), "start-anvil", undefined, 700_000);
  if (anvil.kind === "error") return anvil;
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const started = inspected.value.filter(container => container.service === "anvil" && container.running);
  return started.length === 1 && started[0] && started[0].imageId === found.plan.images.anvil ? ok(started[0]) : err({ code: "RESTARTED_ANVIL_IDENTITY_INVALID" });
}

async function startApplications(host: Host, request: RestartRequest, found: Transition): Promise<Result<void, DeployError>> {
  const { context } = request, deployed = restartCompose(context, found.plan);
  const services = await host(lock(ownerGuard(context) +
    `${deployed} --profile jobs run --rm --no-deps -T provision\n` +
    up(deployed, "reader") + up(deployed, "ponder") +
    `${deployed} --profile jobs run --rm --no-deps -T publish\n` + up(deployed, "backend")), "start-applications", undefined, 1_500_000);
  return services.kind === "error" ? services : ok(undefined);
}

async function startVerified(host: Host, request: RestartRequest, found: Transition, runtime: PublicRuntime, baseline: AnvilState): Promise<Result<void, DeployError>> {
  const { context } = request, deployed = restartCompose(context, found.plan);
  const started = await startAnvilAlone(host, request, found);
  if (started.kind === "error") return started;
  // Checked before the applications and ingress start, so no new transaction can blur the comparison.
  const after = await probeUntilReady(host, started.value.id, runtime, baseline.head.number);
  if (after.kind === "error") return after;
  const ready = chainReady(after.value, runtime);
  if (ready.kind === "error") return ready;
  const preserved = chainPreserved(baseline, after.value);
  if (preserved.kind === "error") return preserved;
  report("anvil", "verified", { head: after.value.head.number, pin: after.value.pinHash });
  const applications = await startApplications(host, request, found);
  if (applications.kind === "error") return applications;
  const local = await untilReady(() => proof(host, started.value.id, baseline.head.number), { code: "STAGING_RUNTIME_NOT_READY" });
  if (local.kind === "error") return local;
  if (local.value.indexGeneration !== found.indexGeneration || local.value.checkpointHash !== baseline.head.hash ||
    runtimePreserved(runtime, local.value.runtime).kind === "error") return err({ code: "FORK_STATE_CHANGED_DURING_RESTART" });
  const ingress = await host(lock(ownerGuard(context) + up(deployed, "caddy") + setPhase(context, "started")), "start-ingress", undefined, 300_000);
  return ingress.kind === "error" ? ingress : ok(undefined);
}

/** A stopped node has no quiet baseline. Verify its new observations and pin before admitting traffic. */
async function startStopped(host: Host, request: RestartRequest, found: Inspection): Promise<Result<Started, DeployError>> {
  const { context } = request, deployed = restartCompose(context, found.plan);
  const started = await startAnvilAlone(host, request, found);
  if (started.kind === "error") return started;
  const applications = await startApplications(host, request, found);
  if (applications.kind === "error") return applications;
  const runtime = await untilReady(() => proof(host, started.value.id), { code: "STAGING_RUNTIME_NOT_READY" });
  if (runtime.kind === "error") return runtime;
  if (runtime.value.indexGeneration !== found.indexGeneration) return err({ code: "RESTARTED_CONFIGURATION_MISMATCH" });
  const state = await probeUntilReady(host, started.value.id, runtime.value.runtime, "latest");
  if (state.kind === "error") return state;
  const ready = chainReady(state.value, runtime.value.runtime);
  if (ready.kind === "error") return ready;
  report("anvil", "verified", { head: state.value.head.number, pin: state.value.pinHash });
  const ingress = await host(lock(ownerGuard(context) + up(deployed, "caddy") + setPhase(context, "started")), "start-ingress", undefined, 300_000);
  return ingress.kind === "error" ? ingress : ok({ runtime: runtime.value.runtime, baseline: state.value });
}

/** The full release contract holds again, and both HTTPS hostnames serve this fork (ACME may need a few attempts). */
async function verify(host: Host, request: RestartRequest, found: Transition, started: Started): Promise<Result<void, DeployError>> {
  let last: DeployError = { code: "RESTART_NOT_READY" };
  const deadline = Date.now() + 10 * 60_000;
  for (let attempt = 0; attempt < 60 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const result = await verifyOnce(host, request, found, started);
    if (result.kind === "ok") return result;
    if (["FORK_STATE_CHANGED_DURING_RESTART", "FORK_HEAD_REGRESSED", "FORK_CHECKPOINT_NOT_CANONICAL", "RESTARTED_IMAGE_MISMATCH"].includes(result.error.code))
      return result;
    last = result.error;
    await delay(10_000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

async function verifyOnce(host: Host, request: RestartRequest, found: Transition, { runtime: expected, baseline }: Started): Promise<Result<void, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value);
  if (topology.kind === "error") return topology;
  const { anvil, backend, reader, ponder, postgres, ingress } = topology.value;
  if (anvil.imageId !== found.plan.images.anvil || APPLICATIONS.some(service => topology.value[service].imageId !== found.plan.images.backend) ||
    postgres.id !== found.database.id || postgres.startedAt !== found.database.startedAt || postgres.restarts !== found.database.restarts)
    return err({ code: "RESTARTED_IMAGE_MISMATCH" });
  if ([anvil, backend, reader, ponder, ingress].some(container => container.configFiles.some(file => !file.startsWith(restartDirectory(request.context) + "/"))))
    return err({ code: "RESTARTED_CONFIGURATION_MISMATCH" });
  const config = await bindings(host, request.origins);
  if (config.kind === "error") return config;
  const runtime = await proof(host, anvil.id, baseline.head.number);
  if (runtime.kind === "error") return runtime;
  if (runtime.value.indexGeneration !== found.indexGeneration ||
    JSON.stringify(config.value.authorizedDeployments) !== JSON.stringify(found.authorizedDeployments))
    return err({ code: "RESTARTED_CONFIGURATION_MISMATCH" });
  const preserved = runtimePreserved(expected, runtime.value.runtime);
  if (preserved.kind === "error") return preserved;
  if (BigInt(runtime.value.head.number) < BigInt(baseline.head.number)) return err({ code: "FORK_HEAD_REGRESSED" });
  if (runtime.value.checkpointHash !== baseline.head.hash) return err({ code: "FORK_CHECKPOINT_NOT_CANONICAL" });
  return await publicIngress(request.origins, baseline.head);
}

async function commit(host: Host, request: RestartRequest, found: Transition): Promise<Result<void, DeployError>> {
  const { context } = request, directory = restartDirectory(context);
  const result = await host(lock(ownerGuard(context) + `test "$(cat ${q(directory + "/phase")})" = started\n` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(found.current)}\n` +
    `ln -s ${q(found.current)} ${q(HOST_ROOT + "/previous.next-" + context.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/previous.next-" + context.transaction)} ${q(HOST_ROOT + "/previous")}\n` +
    `ln -s ${q(directory)} ${q(HOST_ROOT + "/current.next-" + context.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/current.next-" + context.transaction)} ${q(HOST_ROOT + "/current")}\n` +
    setPhase(context, "committed") + `rm -f ${q(ACTIVE)}`), "commit-restart");
  return result.kind === "error" ? result : ok(undefined);
}

/** Undo only what is provably safe for the recorded phase; otherwise leave the lease so releases stay blocked. */
async function recover(host: Host, request: RestartRequest, found: Transition): Promise<Result<string, DeployError>> {
  const { context } = request, directory = restartDirectory(context);
  const read = await host(`if test -f ${q(directory + "/phase")}; then cat ${q(directory + "/phase")}; else printf '%s\\n' absent; fi`, "restart-phase");
  if (read.kind === "error") return read;
  // Nothing was created: the lease or current pointer check refused the restart.
  if (read.value.trim() === "absent") return ok("absent");
  const phase = parsePhase(read.value);
  if (phase.kind === "error") return phase;
  const recovery = recoveryFor(phase.value, found.plan.origin);
  const restoreEnv = (restore: boolean) => restore ? ["compose.env", "anvil.env"].map(name => {
    const path = q(ROOT_ENV + "/" + name);
    return `cp -p ${q(backupDirectory(context) + "/" + name)} ${path}.next\nchmod 600 ${path}.next\nmv -Tf ${path}.next ${path}\n`;
  }).join("") : "";
  switch (recovery.kind) {
    case "none": return ok(phase.value);
    case "retire": {
      const retired = await host(lock(ownerGuard(context) + setPhase(context, "restored") + `rm -f ${q(ACTIVE)}`), "retire-restart");
      return retired.kind === "error" ? retired : ok("retired");
    }
    case "resume-previous": {
      if ("checkpoint" in found) return err({ code: "OFFLINE_CUTOVER_REQUIRED" });
      const waitHealthy = (id: string) => `for attempt in $(seq 1 120); do status=$(docker inspect --format ${q("{{if .State.Health}}{{.State.Health.Status}}{{end}}")} ${q(id)}); ` +
        `test "$status" = healthy && break; sleep 5; done\ntest "$status" = healthy\n`;
      const resumed = await host(lock(ownerGuard(context) +
        `test "$(docker inspect --format '{{.State.Running}} {{.State.Health.Status}}' ${q(found.plan.anvil.id)})" = "true healthy"\n` +
        resumeOrder(found.plan).map(step => `docker start ${q(step.id)} >/dev/null\n` +
          (step.service === "ponder" || step.service === "backend" ? waitHealthy(step.id) : "")).join("") +
        setPhase(context, "restored") + `rm -f ${q(ACTIVE)}`), "resume-previous-runtime", undefined, 1_500_000);
      return resumed.kind === "error" ? resumed : ok("resumed-previous");
    }
    case "leave-stopped": {
      // The runtime was already down; the stopped originals are kept as they are for the operator.
      const left = await host(lock(ownerGuard(context) + restoreEnv(recovery.restoreEnv) + setPhase(context, "restored") + `rm -f ${q(ACTIVE)}`),
        "leave-runtime-stopped");
      return left.kind === "error" ? left : ok("left-stopped");
    }
    case "manual": {
      // Never restore a partial generation. Close any candidate ingress and keep the lease for matched offline recovery.
      const marked = await host(lock(ownerGuard(context) +
        (["starting", "started", "failed"].includes(phase.value)
          ? `${restartCompose(context, found.plan)} stop --timeout 30 caddy\n` : "") + setPhase(context, "failed")), "mark-restart-failed");
      return marked.kind === "error" ? marked : ok("manual-recovery-required");
    }
  }
}

const step = async <T,>(name: string, run: () => Promise<Result<T, DeployError>>): Promise<Result<T, DeployError>> => {
  report(name, "running");
  try { return await run(); } catch { return err({ code: "RESTART_OPERATION_EXCEPTION", operation: name }); }
};

async function restartServing(host: Host, request: RestartRequest, found: Inspection, origin: Extract<Origin, { kind: "serving" }>): Promise<Result<Started, DeployError>> {
  const baseline = await step("quiesce", () => quiesce(host, request, found, origin));
  if (baseline.kind === "error") return baseline;
  for (const [name, run] of [
    ["stop-anvil", () => stopAnvil(host, request, found)],
    ["backup", () => backup(host, request, found)],
    ["configure", () => configure(host, request, found)],
    ["start", () => startVerified(host, request, found, origin.runtime, baseline.value)],
  ] as const) {
    const result = await step(name, run);
    if (result.kind === "error") return result;
  }
  return ok({ runtime: origin.runtime, baseline: baseline.value });
}

async function restartStopped(host: Host, request: RestartRequest, found: Inspection): Promise<Result<Started, DeployError>> {
  for (const [name, run] of [
    ["quiesce", () => stopDependents(host, request, found)],
    ["stop-anvil", () => confirmStopped(host, request, found)],
    ["backup", () => backup(host, request, found)],
    ["configure", () => configure(host, request, found)],
  ] as const) {
    const result = await step(name, run);
    if (result.kind === "error") return result;
  }
  return await step("start", () => startStopped(host, request, found));
}

/** Reason `recover`: a serving Anvil means state B (re-attach dependents); a stopped one leaves its evidence first. */
async function recoverStart(host: Host, request: RestartRequest): Promise<Result<Start | "reattached", DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const mode = recoverMode(inspected.value);
  if (mode.kind === "error") return mode;
  switch (mode.value.kind) {
    case "anvil-serving": {
      const reattached = await reattachDependents(host, request);
      return reattached.kind === "error" ? reattached : ok("reattached");
    }
    case "anvil-stopped": {
      const exit = await recordExitEvidence(host, request, mode.value.anvil);
      return exit.kind === "error" ? exit : ok({ kind: "anvil-stopped", anvil: mode.value.anvil, exit: exit.value });
    }
  }
}

/** Runs one restart. Exported with an injectable host so CI exercises the real command generation. */
export async function restartAnvil(host: Host, request: RestartRequest): Promise<Result<void, DeployError>> {
  report("inspect", "running", { reason: request.context.reason, upstream: request.upstreamDisplay });
  let start: Start = { kind: "serving" };
  if (request.context.reason === "recover") {
    const recovered = await recoverStart(host, request);
    if (recovered.kind === "error") return recovered;
    if (recovered.value === "reattached") return ok(undefined);
    start = recovered.value;
  }
  const inspected = await inspect(host, request, start);
  if (inspected.kind === "error") return inspected;
  const found = inspected.value, plan = found.plan;
  report("plan", "ready", { reason: request.context.reason, origin: plan.origin, indexGeneration: found.indexGeneration,
    anvilImage: plan.images.anvil, anvilBinarySha256: found.hostBinary, anvilEnv: request.env.redacted.split("\n").filter(Boolean) });
  const prepared = await step("prepare", () => prepare(host, request, found));
  if (prepared.kind === "error") return await failed(host, request, found, prepared.error);
  let started: Result<Started, DeployError>;
  if ("checkpoint" in found) {
    // Legacy services are already offline. No automatic release ever enters this branch.
    const { runtime, baseline } = found.checkpoint;
    for (const [name, run] of [
      ["backup", () => backup(host, request, found)],
      ["configure", () => configure(host, request, found)],
      ["start", () => startVerified(host, request, found, runtime, baseline)],
    ] as const) {
      const result = await step(name, run);
      if (result.kind === "error") return await failed(host, request, found, result.error);
    }
    started = ok(found.checkpoint);
  } else {
    started = found.origin.kind === "serving" ? await restartServing(host, request, found, found.origin) : await restartStopped(host, request, found);
  }
  if (started.kind === "error") return await failed(host, request, found, started.error);
  for (const [name, run] of [
    ["verify", () => verify(host, request, found, started.value)],
    ["commit", () => commit(host, request, found)],
  ] as const) {
    const result = await step(name, run);
    if (result.kind === "error") return await failed(host, request, found, result.error);
  }
  report("restart", "committed", { reason: request.context.reason, directory: restartDirectory(request.context), head: started.value.baseline.head.number });
  return ok(undefined);
}

async function failed(host: Host, request: RestartRequest, found: Transition, failure: DeployError): Promise<Result<void, DeployError>> {
  report("restart", "failed", { code: failure.code, operation: failure.operation });
  const recovered = await recover(host, request, found);
  if (recovered.kind === "error") return err({ code: "RESTART_RECOVERY_FAILED", operation: recovered.error.code });
  report("recovery", recovered.value, { backup: backupDirectory(request.context) });
  return err(failure);
}

async function main(): Promise<Result<void, DeployError>> {
  if (process.argv.length !== 2) return err({ code: "INVALID_RESTART_ARGUMENTS" });
  // Read the key once and keep it out of every child process environment.
  const secret = process.env[UPSTREAM_SECRET];
  delete process.env[UPSTREAM_SECRET];
  const context = restartContext(process.env);
  if (context.kind === "error") return context;
  const head = await command("git", ["rev-parse", "HEAD"], "source-identity");
  if (head.kind === "error") return head;
  if (head.value.trim() !== context.value.sha) return err({ code: "RESTART_SOURCE_SHA_MISMATCH" });
  const origins = configuredOrigins(process.env.STAGING_BACKEND_ORIGIN, process.env.STAGING_WALLET_RPC_ORIGIN);
  if (origins.kind === "error") return origins;
  const upstream = parseUpstream(secret);
  if (upstream.kind === "error") return upstream;
  const sources: Partial<RestartRequest["sources"]> = {};
  let template: string;
  try {
    template = await readFile(path.join("deploy", "env", "stage", "anvil.env.example"), "utf8");
    for (const filename of SOURCE_FILES) sources[filename] = await readFile(path.join("deploy", filename), "utf8");
  } catch { return err({ code: "RESTART_SOURCE_MISSING" }); }
  const env = renderAnvilEnv(template, upstream.value);
  if (env.kind === "error") return env;
  const [composeFile, stage, ingress, caddyfile] = SOURCE_FILES.map(filename => sources[filename]);
  if (composeFile === undefined || stage === undefined || ingress === undefined || caddyfile === undefined) return err({ code: "RESTART_SOURCE_MISSING" });
  return await restartAnvil(hostAdapter(context.value.sshConfig), { context: context.value, origins: origins.value, env: env.value,
    upstreamDisplay: upstream.value.display,
    sources: { "compose.yaml": composeFile, "compose.stage.yaml": stage, "compose.ingress.yaml": ingress, Caddyfile: caddyfile } });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.on("SIGINT", cancelOperations);
  process.on("SIGTERM", cancelOperations);
  try {
    const result = await main();
    if (result.kind === "error") { console.error(JSON.stringify(result.error)); process.exitCode = 1; }
  } catch { console.error(JSON.stringify({ code: cancellation.signal.aborted ? "RELEASE_CANCELLED" : "STAGING_RESTART_UNEXPECTED_FAILURE" })); process.exitCode = 1; }
  finally { process.removeListener("SIGINT", cancelOperations); process.removeListener("SIGTERM", cancelOperations); }
}
