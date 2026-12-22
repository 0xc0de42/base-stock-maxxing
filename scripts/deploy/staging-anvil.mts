#!/usr/bin/env node
/** Manual staging Anvil restart (workflow staging-anvil.yml). The only writer of the host's anvil.env.
 * Sequence: inspect -> prepare -> quiesce ingress/applications -> stop Anvil -> back up -> write anvil.env ->
 * start anvil, backend, gateway, caddy -> verify -> commit. Decisions live in staging-anvil-policy.mts. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import type { PublicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { ANVIL_ENV_PATH, UPSTREAM_SECRET, anvilEnvInstallCommand, parseUpstream, renderAnvilEnv, type AnvilEnv } from "./staging-anvil-env.mjs";
import { INGRESS_IMAGE, HOST_ROOT, VOLUMES, configuredOrigins, releasePath, shellQuote as q, verifyTopology,
  type DeployError, type StagingOrigins } from "./staging-policy.mjs";
import { ACTIVE, ROOT_ENV, bindings, cancelOperations, cancellation, command, compose, containers, hostAdapter, jsonCommand, lock,
  proof, publicIngress, writeRemote, type Host } from "./staging-host.mjs";
import { START_ORDER, anvilState, backupDirectory, backupFits, chainContinues, chainPreserved, chainReady, parsePhase, planRestart, recoveryFor,
  restartContext, restartDirectory, restartOverride, restartTopology, resumeOrder, runtimePreserved, stopOutcome,
  type AnvilState, type RestartContext, type RestartPlan } from "./staging-anvil-policy.mjs";

/** Committed files uploaded into the restart directory; the Caddyfile is bind-mounted relative to it. */
export const SOURCE_FILES = ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "Caddyfile"] as const;
export interface RestartRequest {
  context: RestartContext;
  origins: StagingOrigins;
  env: AnvilEnv;
  upstreamDisplay: string;
  sources: Record<(typeof SOURCE_FILES)[number], string>;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const report = (step: string, status: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ check: "staging-anvil-restart", step, status, ...extra }));
const ownerGuard = (context: RestartContext) => `test "$(cat ${q(ACTIVE)})" = ${q(context.transaction)}\n`;
const setPhase = (context: RestartContext, phase: string) => `printf '%s\\n' ${q(phase)} > ${q(restartDirectory(context) + "/phase")}\n`;
const restartFiles = (context: RestartContext) =>
  ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "release.override.json"].map(file => `${restartDirectory(context)}/deploy/${file}`);
const restartCompose = (context: RestartContext, plan: RestartPlan) => compose(restartFiles(context), plan.images.backend);
const volumePath = (name: string) => `$(docker volume inspect --format ${q("{{.Mountpoint}}")} ${q(name)})`;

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

/** Polls Anvil's own probe until it answers; the container is healthy only after its archive preflight and state load. */
async function probeUntilReady(host: Host, anvil: string, runtime: PublicRuntime, checkpoint: string): Promise<Result<AnvilState, DeployError>> {
  let last: Result<AnvilState, DeployError> = err({ code: "ANVIL_NOT_READY" });
  for (let attempt = 0; attempt < 12; attempt++) {
    last = await probeAnvil(host, anvil, runtime, checkpoint);
    if (last.kind === "ok" || cancellation.signal.aborted) return last;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return last;
}

type Inspection = { current: string; hostBinary: string; currentEnv: string; plan: RestartPlan; runtime: PublicRuntime; before: AnvilState };

async function inspect(host: Host, request: RestartRequest): Promise<Result<Inspection, DeployError>> {
  const identity = await host(`test ! -e ${q(ACTIVE)}\ndocker volume inspect ${VOLUMES.slice(0, 3).map(q).join(" ")} >/dev/null\n` +
    `test -f ${q(ROOT_ENV + "/compose.env")}\ntest -f ${q(ANVIL_ENV_PATH)}\ntest -x ${q(HOST_ROOT + "/bin/anvil")}\n` +
    `test -L ${q(HOST_ROOT + "/current")}\nreadlink -e ${q(HOST_ROOT + "/current")}\n` +
    `sha256sum ${q(HOST_ROOT + "/bin/anvil")} | cut -d ' ' -f 1\nsha256sum ${q(ANVIL_ENV_PATH)} | cut -d ' ' -f 1`, "host-identity");
  if (identity.kind === "error") return identity;
  const [current, hostBinary, currentEnv, ...extra] = identity.value.trim().split("\n");
  if (extra.length || !releasePath(current) || !hostBinary || !currentEnv) return err({ code: "HOST_RELEASE_IDENTITY_INVALID" });
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = restartTopology(inspected.value);
  if (topology.kind === "error") return topology;
  const running = await host(`docker exec ${q(topology.value.anvil.id)} node -e ${q("process.stdout.write(require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('/usr/local/bin/anvil')).digest('hex'))")}`, "running-anvil-binary");
  if (running.kind === "error") return running;
  // The restart installs the configured origins' ingress, so the host env files must already name them.
  const config = await bindings(host, request.origins);
  if (config.kind === "error") return config;
  const runtime = await proof(host, topology.value.anvil.id);
  if (runtime.kind === "error") return runtime;
  const before = await probeAnvil(host, topology.value.anvil.id, runtime.value.runtime, "latest");
  if (before.kind === "error") return before;
  const ready = chainReady(before.value, runtime.value.runtime);
  if (ready.kind === "error") return ready;
  const plan = planRestart({ reason: request.context.reason, topology: topology.value, hostBinarySha256: hostBinary,
    runningBinarySha256: running.value.trim(), currentEnvSha256: currentEnv, nextEnvSha256: sha256(request.env.secretContents) });
  if (plan.kind === "error") return plan;
  const space = await host(`chain=${volumePath(VOLUMES[0])}\ncache=${volumePath(VOLUMES[2])}\n` +
    `printf '%s %s\\n' "$(du -sb --total "$chain/chain" "$cache" | tail -n 1 | cut -f 1)" "$(df -B1 --output=avail ${q(HOST_ROOT)} | tail -n 1 | tr -d ' ')"`, "backup-space");
  if (space.kind === "error") return space;
  const fits = backupFits(space.value);
  if (fits.kind === "error") return fits;
  return ok({ current, hostBinary, currentEnv, plan: plan.value, runtime: runtime.value.runtime, before: before.value });
}

async function prepare(host: Host, request: RestartRequest, found: Inspection): Promise<Result<void, DeployError>> {
  const { context } = request, directory = restartDirectory(context), backup = backupDirectory(context);
  const begin = await host(lock(`test ! -e ${q(ACTIVE)}\ntest "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(found.current)}\n` +
    `mkdir -m 700 ${q(directory)}\nmkdir -m 700 ${q(directory + "/deploy")}\n` + setPhase(context, "preparing") +
    `printf '%s\\n' ${q(context.transaction)} > ${q(ACTIVE)}\n` +
    `printf '%s\\n' ${q(context.reason)} > ${q(directory + "/reason")}\n` +
    `ln -s ${q(HOST_ROOT + "/env")} ${q(directory + "/deploy/env")}\n` +
    `mkdir -p -m 700 ${q(path.posix.dirname(backup))}\nmkdir -m 700 ${q(backup)}\n` +
    `for file in frontend.json image; do if test -f ${q(found.current)}/"$file"; then cp -p ${q(found.current)}/"$file" ${q(directory)}/"$file"; fi; done\n` +
    // Certificates persist here; the first restart after cutover creates it, later ones reuse it.
    `docker volume inspect ${q(VOLUMES[3])} >/dev/null 2>&1 || docker volume create ${q(VOLUMES[3])} >/dev/null`), "begin-restart");
  if (begin.kind === "error") return begin;
  for (const filename of SOURCE_FILES) {
    const written = await writeRemote(host, `${directory}/deploy/${filename}`, request.sources[filename], "upload-compose");
    if (written.kind === "error") return written;
  }
  const override = await writeRemote(host, `${directory}/deploy/release.override.json`, JSON.stringify(restartOverride(found.plan.images)) + "\n", "upload-compose");
  if (override.kind === "error") return override;
  const images = [found.plan.images.anvil, found.plan.images.backend, found.plan.images.gateway, INGRESS_IMAGE];
  const ready = await host(lock(ownerGuard(context) +
    `timeout --signal=TERM --kill-after=15s 300 docker pull ${q(INGRESS_IMAGE)} >/dev/null\n` +
    `docker image inspect ${images.map(q).join(" ")} >/dev/null\n` +
    `${restartCompose(context, found.plan)} config --quiet\n` + setPhase(context, "prepared")), "prepare-restart", undefined, 400_000);
  return ready.kind === "error" ? ready : ok(undefined);
}

/** Close public ingress and stop the applications, so nothing writes to the chain while it is captured and stopped. */
async function quiesce(host: Host, request: RestartRequest, found: Inspection): Promise<Result<AnvilState, DeployError>> {
  const stopped = await host(lock(ownerGuard(request.context) + setPhase(request.context, "stopping") +
    found.plan.quiesce.map(step => `docker stop --time ${step.graceSeconds} ${q(step.id)} >/dev/null\n`).join("")), "quiesce-runtime", undefined, 400_000);
  if (stopped.kind === "error") return stopped;
  const baseline = await probeAnvil(host, found.plan.anvil.id, found.runtime, found.before.head.number);
  if (baseline.kind === "error") return baseline;
  const ready = chainReady(baseline.value, found.runtime);
  if (ready.kind === "error") return ready;
  // Nothing may have rewound between the serving inspection and this quiet capture.
  const continued = chainContinues(found.before, baseline.value);
  return continued.kind === "error" ? continued : baseline;
}

async function stopAnvil(host: Host, request: RestartRequest, found: Inspection): Promise<Result<void, DeployError>> {
  const { anvil } = found.plan;
  const result = await host(lock(ownerGuard(request.context) + `docker stop --time ${anvil.graceSeconds} ${q(anvil.id)} >/dev/null\n` +
    setPhase(request.context, "stopped") +
    `docker inspect --format ${q("{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}")} ${q(anvil.id)}`), "stop-anvil", undefined, 300_000);
  return result.kind === "error" ? result : stopOutcome(result.value);
}

/** The stopped chain directory, the whole fork cache and the previous anvil.env, privately on the host. */
async function backup(host: Host, request: RestartRequest): Promise<Result<void, DeployError>> {
  const target = backupDirectory(request.context);
  const result = await host(lock(ownerGuard(request.context) +
    `chain=${volumePath(VOLUMES[0])}\ncache=${volumePath(VOLUMES[2])}\ntest -f "$chain/chain/state.json"\n` +
    `cp -p ${q(ANVIL_ENV_PATH)} ${q(target + "/anvil.env")}\n` +
    `tar -C "$chain" -cf ${q(target + "/chain.tar")} chain\ntar -C "$cache" -cf ${q(target + "/cache.tar")} .\n` +
    `chmod 600 ${q(target)}/*\ncd ${q(target)}\nsha256sum anvil.env chain.tar cache.tar > SHA256SUMS\nchmod 600 SHA256SUMS\n` +
    setPhase(request.context, "backed-up")), "backup-anvil-state", undefined, 1_800_000);
  return result.kind === "error" ? result : ok(undefined);
}

/** The upstream key travels only on stdin, never in argv, output or logs. */
async function configure(host: Host, request: RestartRequest): Promise<Result<void, DeployError>> {
  const installed = await host(lock(ownerGuard(request.context) + anvilEnvInstallCommand() + setPhase(request.context, "configured") +
    `sha256sum ${q(ANVIL_ENV_PATH)} | cut -d ' ' -f 1`), "install-anvil-env", request.env.secretContents);
  if (installed.kind === "error") return installed;
  return installed.value.trim() === sha256(request.env.secretContents) ? ok(undefined) : err({ code: "ANVIL_ENV_INSTALL_MISMATCH" });
}

async function start(host: Host, request: RestartRequest, found: Inspection, baseline: AnvilState): Promise<Result<void, DeployError>> {
  const { context } = request, deployed = restartCompose(context, found.plan);
  const up = (service: (typeof START_ORDER)[number]) => service === "anvil" || service === "backend"
    ? `timeout --signal=TERM --kill-after=15s 630 ${deployed} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 600 ${service}\n`
    : `timeout --signal=TERM --kill-after=15s 120 ${deployed} up -d --no-deps --no-build --pull never --force-recreate ${service}\n`;
  const [first, ...rest] = START_ORDER;
  const anvil = await host(lock(ownerGuard(context) + setPhase(context, "starting") +
    found.plan.remove.map(id => `docker rm ${q(id)} >/dev/null\n`).join("") + up(first)), "start-anvil", undefined, 700_000);
  if (anvil.kind === "error") return anvil;
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const started = inspected.value.filter(container => container.service === "anvil" && container.running);
  if (started.length !== 1 || !started[0] || started[0].imageId !== found.plan.images.anvil) return err({ code: "RESTARTED_ANVIL_IDENTITY_INVALID" });
  // Checked before the applications and ingress start, so no new transaction can blur the comparison.
  const after = await probeUntilReady(host, started[0].id, found.runtime, baseline.head.number);
  if (after.kind === "error") return after;
  const ready = chainReady(after.value, found.runtime);
  if (ready.kind === "error") return ready;
  const preserved = chainPreserved(baseline, after.value);
  if (preserved.kind === "error") return preserved;
  report("anvil", "verified", { head: after.value.head.number, pin: after.value.pinHash });
  const services = await host(lock(ownerGuard(context) + rest.map(up).join("") + setPhase(context, "started")), "start-services", undefined, 900_000);
  return services.kind === "error" ? services : ok(undefined);
}

/** The full release contract holds again, and both HTTPS hostnames serve this fork (ACME may need a few attempts). */
async function verify(host: Host, request: RestartRequest, found: Inspection, baseline: AnvilState): Promise<Result<void, DeployError>> {
  let last: DeployError = { code: "RESTART_NOT_READY" };
  const deadline = Date.now() + 10 * 60_000;
  for (let attempt = 0; attempt < 60 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const result = await verifyOnce(host, request, found, baseline);
    if (result.kind === "ok") return result;
    if (["FORK_STATE_CHANGED_DURING_RESTART", "FORK_HEAD_REGRESSED", "FORK_CHECKPOINT_NOT_CANONICAL", "RESTARTED_IMAGE_MISMATCH"].includes(result.error.code))
      return result;
    last = result.error;
    await delay(10_000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

async function verifyOnce(host: Host, request: RestartRequest, found: Inspection, baseline: AnvilState): Promise<Result<void, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value, true);
  if (topology.kind === "error") return topology;
  const { anvil, backend, gateway, ingress } = topology.value;
  if (anvil.imageId !== found.plan.images.anvil || backend.imageId !== found.plan.images.backend || gateway.imageId !== found.plan.images.gateway)
    return err({ code: "RESTARTED_IMAGE_MISMATCH" });
  if ([anvil, backend, gateway, ingress].some(container => container.configFiles.some(file => !file.startsWith(restartDirectory(request.context) + "/"))))
    return err({ code: "RESTARTED_CONFIGURATION_MISMATCH" });
  const config = await bindings(host, request.origins);
  if (config.kind === "error") return config;
  const runtime = await proof(host, anvil.id, baseline.head.number);
  if (runtime.kind === "error") return runtime;
  const preserved = runtimePreserved(found.runtime, runtime.value.runtime);
  if (preserved.kind === "error") return preserved;
  if (BigInt(runtime.value.head.number) < BigInt(baseline.head.number)) return err({ code: "FORK_HEAD_REGRESSED" });
  if (runtime.value.checkpointHash !== baseline.head.hash) return err({ code: "FORK_CHECKPOINT_NOT_CANONICAL" });
  return await publicIngress(request.origins, baseline.head);
}

async function commit(host: Host, request: RestartRequest, found: Inspection): Promise<Result<void, DeployError>> {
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
async function recover(host: Host, request: RestartRequest, found: Inspection): Promise<Result<string, DeployError>> {
  const { context } = request, directory = restartDirectory(context);
  const read = await host(`if test -f ${q(directory + "/phase")}; then cat ${q(directory + "/phase")}; else printf '%s\\n' absent; fi`, "restart-phase");
  if (read.kind === "error") return read;
  // Nothing was created: the lease or current pointer check refused the restart.
  if (read.value.trim() === "absent") return ok("absent");
  const phase = parsePhase(read.value);
  if (phase.kind === "error") return phase;
  const recovery = recoveryFor(phase.value);
  switch (recovery.kind) {
    case "none": return ok(phase.value);
    case "retire": {
      const retired = await host(lock(ownerGuard(context) + setPhase(context, "restored") + `rm -f ${q(ACTIVE)}`), "retire-restart");
      return retired.kind === "error" ? retired : ok("retired");
    }
    case "resume-previous": {
      const waitHealthy = (id: string) => `for attempt in $(seq 1 120); do status=$(docker inspect --format ${q("{{if .State.Health}}{{.State.Health.Status}}{{end}}")} ${q(id)}); ` +
        `test "$status" = healthy && break; sleep 5; done\ntest "$status" = healthy\n`;
      const restoreEnv = recovery.restoreEnv ? `cp -p ${q(backupDirectory(context) + "/anvil.env")} ${q(ANVIL_ENV_PATH + ".next")}\n` +
        `chmod 600 ${q(ANVIL_ENV_PATH + ".next")}\nmv -f ${q(ANVIL_ENV_PATH + ".next")} ${q(ANVIL_ENV_PATH)}\n` : "";
      const resumed = await host(lock(ownerGuard(context) + restoreEnv +
        resumeOrder(found.plan).map(step => `docker start ${q(step.id)} >/dev/null\n` +
          (step.service === "anvil" || step.service === "backend" ? waitHealthy(step.id) : "")).join("") +
        setPhase(context, "restored") + `rm -f ${q(ACTIVE)}`), "resume-previous-runtime", undefined, 1_500_000);
      return resumed.kind === "error" ? resumed : ok("resumed-previous");
    }
    case "manual": {
      const marked = await host(lock(ownerGuard(context) + setPhase(context, "failed")), "mark-restart-failed");
      return marked.kind === "error" ? marked : ok("manual-recovery-required");
    }
  }
}

/** Runs one restart. Exported with an injectable host so CI exercises the real command generation. */
export async function restartAnvil(host: Host, request: RestartRequest): Promise<Result<void, DeployError>> {
  report("inspect", "running", { reason: request.context.reason, upstream: request.upstreamDisplay });
  const inspected = await inspect(host, request);
  if (inspected.kind === "error") return inspected;
  const found = inspected.value, plan = found.plan;
  report("plan", "ready", { reason: plan.reason, changes: plan.changes, retiredTunnels: plan.retired.length,
    anvilImage: plan.images.anvil, head: found.before.head.number, anvilEnv: request.env.redacted.split("\n").filter(Boolean) });
  const step = async <T,>(name: string, run: () => Promise<Result<T, DeployError>>): Promise<Result<T, DeployError>> => {
    report(name, "running");
    try { return await run(); } catch { return err({ code: "RESTART_OPERATION_EXCEPTION", operation: name }); }
  };
  const prepared = await step("prepare", () => prepare(host, request, found));
  if (prepared.kind === "error") return await failed(host, request, found, prepared.error);
  const baseline = await step("quiesce", () => quiesce(host, request, found));
  if (baseline.kind === "error") return await failed(host, request, found, baseline.error);
  for (const [name, run] of [
    ["stop-anvil", () => stopAnvil(host, request, found)],
    ["backup", () => backup(host, request)],
    ["configure", () => configure(host, request)],
    ["start", () => start(host, request, found, baseline.value)],
    ["verify", () => verify(host, request, found, baseline.value)],
    ["commit", () => commit(host, request, found)],
  ] as const) {
    const result = await step(name, run);
    if (result.kind === "error") return await failed(host, request, found, result.error);
  }
  report("restart", "committed", { reason: plan.reason, directory: restartDirectory(request.context), head: baseline.value.head.number });
  return ok(undefined);
}

async function failed(host: Host, request: RestartRequest, found: Inspection, failure: DeployError): Promise<Result<void, DeployError>> {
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
