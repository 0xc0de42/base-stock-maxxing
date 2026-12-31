/** Host-side boot and shutdown coordinator, run as root by fusion-runtime.service (host-runtime-main.mts).
 * shutdown: close ingress -> stop applications -> capture the quiet fork -> stop Anvil -> stop PostgreSQL -> record.
 * boot: verify and consume that record -> PostgreSQL -> Anvil -> index, API and application -> Caddy -> verify.
 * renew: extend the service credential of the active release.
 * Anything else leaves traffic closed for operator recovery. It never fetches a release, runs a schema
 * migration, deploys contracts, seeds the demo or creates a fork. Decisions live in host-runtime-policy.mts. */
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { APPLICATION_STOP_GRACE_SECONDS, ANVIL_STOP_GRACE_SECONDS, INGRESS_STOP_GRACE_SECONDS, chainContinues, chainPreserved, chainReady,
  runtimePreserved, stopOutcome, type AnvilState } from "./staging-anvil-policy.mjs";
import { CONSUMED_RECORD, SHUTDOWN_RECORD, installation, resumable, serviceIdentities, shutdownRecord, type Installation,
  type ShutdownRecord } from "./host-runtime-policy.mjs";
import { ACTIVE, DEPLOY_SOURCES, ROOT_ENV, applicationReady, bindings, compose, containers, deployComposeFiles, jsonCommand, lock, privateApi, proof,
  renewCredential, type Host } from "./staging-host.mjs";
import { indexedApplications, probeAnvil, probeUntilReady, selectGeneration, untilReady, up } from "./staging-runtime.mjs";
import { APPLICATIONS, HOST_ROOT, VOLUMES, configuredOrigins, envLines, record, releaseId, shellQuote as q, verifyTopology, volume,
  type Container, type DeployError, type Snapshot, type StagingOrigins } from "./staging-policy.mjs";

type Lease = { owner: string };
export type BootOutcome = "resumed" | "already-serving";
const DATABASE_STOP_GRACE_SECONDS = 120;
const TMPFILES = "/etc/tmpfiles.d/fusion-stage.conf";

/** One JSON line per step in the systemd journal. Callers pass only identities and stable codes. */
const report = (step: string, status: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ check: "host-runtime", step, status, ...extra }));
const ownerGuard = (lease: Lease) => `test "$(cat ${q(ACTIVE)})" = ${q(lease.owner)}\n`;

/** An existing lease belongs to an active or interrupted writer. It is reported, never cleared. */
async function takeLease(host: Host, operation: "boot" | "shutdown"): Promise<Result<Lease, DeployError>> {
  const lease = { owner: `host-${operation}-${randomUUID()}` };
  const taken = await host(lock(`if test -e ${q(ACTIVE)}; then echo held; exit 0; fi\n` +
    `printf '%s\\n' ${q(lease.owner)} > ${q(ACTIVE)}\necho taken`), "take-runtime-lease", undefined, 700_000);
  if (taken.kind === "error") return taken;
  return taken.value.trim() === "taken" ? ok(lease) : err({ code: "DEPLOYMENT_LEASE_HELD" });
}
async function releaseLease(host: Host, lease: Lease): Promise<Result<void, DeployError>> {
  const released = await host(lock(ownerGuard(lease) + `rm -f ${q(ACTIVE)}`), "release-runtime-lease");
  return released.kind === "error" ? released : ok(undefined);
}

async function readInstallation(host: Host): Promise<Result<Installation, DeployError>> {
  const digest = " | sha256sum | cut -d ' ' -f 1\n";
  const read = await host(`test -L ${q(HOST_ROOT + "/current")}\ncurrent=$(readlink -e ${q(HOST_ROOT + "/current")})\nprintf '%s\\n' "$current"\n` +
    `sha256sum ${q(HOST_ROOT + "/bin/anvil")} | cut -d ' ' -f 1\n` +
    `(cd "$current/deploy" && sha256sum ${[...DEPLOY_SOURCES, "release.override.json"].map(q).join(" ")} && cd ${q(ROOT_ENV)} && ` +
    `find . -maxdepth 1 -type f -name '*.env' -print0 | sort -z | xargs -0 sha256sum)` + digest +
    `chain=$(docker volume inspect --format '{{.Mountpoint}}' ${q(volume("chain"))})\ncd "$chain"\n` +
    `for file in chain/state.json chain/mnemonic fork.json indexed.json; do test -s "$file"; done\n` +
    `sha256sum chain/state.json chain/mnemonic fork.json indexed.json` + digest +
    `docker volume inspect --format '{{.Name}} {{.CreatedAt}}' ${VOLUMES.map(q).join(" ")}`, "host-installation", undefined, 300_000);
  return read.kind === "error" ? read : installation(read.value);
}

async function hostOrigins(host: Host): Promise<Result<StagingOrigins, DeployError>> {
  const keys = ["STAGING_APP_HOST", "STAGING_RPC_HOST"];
  const read = await host(`grep -E '^STAGING_(APP|RPC)_HOST=' ${q(ROOT_ENV + "/compose.env")}`, "host-origins");
  if (read.kind === "error") return read;
  const parsed = envLines(read.value, keys);
  if (parsed.kind === "error") return parsed;
  return configuredOrigins("https://" + parsed.value.STAGING_APP_HOST, "https://" + parsed.value.STAGING_RPC_HOST);
}

/** The cluster identifier also proves that the expected database exists and answers. */
async function databaseSystem(host: Host, postgres: string): Promise<Result<string, DeployError>> {
  const read = await host(`docker exec --user postgres ${q(postgres)} psql -X -At -d fusion -c 'select system_identifier from pg_control_system()'`, "database-system");
  return read.kind === "error" ? read : ok(read.value.trim());
}

type Serving = Omit<ShutdownRecord, "installation" | "version">;

/** The complete serving contract, read before anything stops. */
async function observe(host: Host): Promise<Result<Serving & { topology: Snapshot["containers"] }, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value);
  if (topology.kind === "error") return topology;
  const { anvil, postgres } = topology.value;
  const origins = await hostOrigins(host);
  if (origins.kind === "error") return origins;
  const config = await bindings(host, origins.value);
  if (config.kind === "error") return config;
  const runtime = await proof(host, anvil.id);
  if (runtime.kind === "error") return runtime;
  const state = await probeAnvil(host, anvil.id, runtime.value.runtime, "latest");
  if (state.kind === "error") return state;
  const ready = chainReady(state.value, runtime.value.runtime);
  if (ready.kind === "error") return ready;
  const database = await databaseSystem(host, postgres.id);
  if (database.kind === "error") return database;
  return ok({ topology: topology.value, containers: serviceIdentities(topology.value), databaseSystem: database.value, origins: origins.value,
    indexGeneration: runtime.value.indexGeneration, runtime: runtime.value.runtime, state: state.value });
}

const GRACE_SECONDS: Record<string, number> = { caddy: INGRESS_STOP_GRACE_SECONDS, anvil: ANVIL_STOP_GRACE_SECONDS, postgres: DATABASE_STOP_GRACE_SECONDS };
/** Stops the named services one after another. Services that already stopped or never started are skipped. */
async function stopServices(host: Host, lease: Lease, services: readonly string[]): Promise<Result<void, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  for (const service of services) for (const container of inspected.value.filter(item => item.service === service && item.running)) {
    const stopped = await host(lock(ownerGuard(lease) + `docker stop --time ${GRACE_SECONDS[service] ?? APPLICATION_STOP_GRACE_SECONDS} ${q(container.id)} >/dev/null\n` +
      `docker inspect --format '{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}}' ${q(container.id)}`), "stop-" + service, undefined, 240_000);
    if (stopped.kind === "error") return stopped;
    if ((service === "anvil" || service === "postgres") && stopOutcome(stopped.value).kind === "error")
      return err({ code: service === "anvil" ? "ANVIL_STOP_NOT_GRACEFUL" : "DATABASE_STOP_NOT_GRACEFUL" });
  }
  return ok(undefined);
}
const CLIENTS = ["caddy", ...[...APPLICATIONS].reverse()];

/** The last read before Anvil stops: nothing can write any more, and nothing rewound since `before`. */
async function quietState(host: Host, serving: Serving): Promise<Result<AnvilState, DeployError>> {
  const quiet = await probeAnvil(host, serving.containers.anvil.id, serving.runtime, serving.state.head.number);
  if (quiet.kind === "error") return quiet;
  const continued = chainContinues(serving.state, quiet.value);
  if (continued.kind === "error") return continued;
  const ready = chainReady(quiet.value, serving.runtime);
  // The record's own checkpoint is its head.
  return ready.kind === "error" ? ready : ok({ ...quiet.value, checkpointHash: quiet.value.head.hash });
}

/** Written last, synced and renamed into place, so an interrupted shutdown leaves no record. */
async function writeRecord(host: Host, lease: Lease, value: ShutdownRecord): Promise<Result<void, DeployError>> {
  const next = q(SHUTDOWN_RECORD + ".next");
  const written = await host(lock(ownerGuard(lease) + `rm -f ${next}\ncat > ${next}\nchmod 600 ${next}\nsync ${next}\n` +
    `mv -Tf ${next} ${q(SHUTDOWN_RECORD)}\nsync ${q(path.posix.dirname(SHUTDOWN_RECORD))}`), "write-shutdown-record", JSON.stringify(value) + "\n");
  return written.kind === "error" ? written : ok(undefined);
}

/** Always stops in order. Only a completely verified shutdown leaves the single-use record. */
export async function shutdown(host: Host): Promise<Result<void, DeployError>> {
  const lease = await takeLease(host, "shutdown");
  if (lease.kind === "error") return lease;
  const result = await stopAndRecord(host, lease.value);
  report("shutdown", result.kind === "ok" ? "recorded" : "unverified", result.kind === "error" ? result.error : {});
  const released = await releaseLease(host, lease.value);
  return result.kind === "error" ? result : released;
}

async function stopAndRecord(host: Host, lease: Lease): Promise<Result<void, DeployError>> {
  const cleared = await host(lock(ownerGuard(lease) + `rm -f ${q(SHUTDOWN_RECORD)}`), "clear-shutdown-record");
  const serving = await observe(host);
  report("inspect", serving.kind, serving.kind === "error" ? serving.error : { head: serving.value.state.head.number });
  const clients = await stopServices(host, lease, CLIENTS);
  const quiet = serving.kind === "error" ? serving : clients.kind === "error" ? clients : await quietState(host, serving.value);
  const anvil = await stopServices(host, lease, ["anvil"]);
  const postgres = await stopServices(host, lease, ["postgres"]);
  for (const step of [cleared, serving, clients, quiet, anvil, postgres]) if (step.kind === "error") return step;
  if (serving.kind === "error" || quiet.kind === "error") return err({ code: "SHUTDOWN_UNVERIFIED" });
  const installed = await readInstallation(host);
  if (installed.kind === "error") return installed;
  const { topology: _, ...observed } = serving.value;
  const checked = shutdownRecord(JSON.parse(JSON.stringify({ version: 1, ...observed, installation: installed.value, state: quiet.value })));
  return checked.kind === "error" ? checked : await writeRecord(host, lease, checked.value);
}

/** Read-only except for the final rename, which makes the record unusable for any later boot. */
async function consumeRecord(host: Host, lease: Lease, stopped: Container[]): Promise<Result<ShutdownRecord, DeployError>> {
  const present = await host(`if test -e ${q(SHUTDOWN_RECORD)}; then test "$(stat -c '%u:%g:%a' ${q(SHUTDOWN_RECORD)})" = 0:0:600; echo present; else echo missing; fi`, "shutdown-record-present");
  if (present.kind === "error") return present;
  if (present.value.trim() !== "present") return err({ code: "SHUTDOWN_RECORD_MISSING" });
  const raw = await jsonCommand(host, `cat ${q(SHUTDOWN_RECORD)}`, "shutdown-record");
  if (raw.kind === "error") return raw;
  const parsed = shutdownRecord(raw.value);
  if (parsed.kind === "error") return parsed;
  const installed = await readInstallation(host);
  if (installed.kind === "error") return installed;
  const matches = resumable(parsed.value, installed.value, stopped);
  if (matches.kind === "error") return matches;
  const images = [...new Set(Object.values(parsed.value.containers).map(item => item.imageId))];
  const consumed = await host(lock(ownerGuard(lease) + `docker image inspect ${images.map(q).join(" ")} >/dev/null\n` +
    `mv -Tf ${q(SHUTDOWN_RECORD)} ${q(CONSUMED_RECORD)}\nsync ${q(path.posix.dirname(SHUTDOWN_RECORD))}`), "consume-shutdown-record");
  return consumed.kind === "error" ? consumed : parsed;
}

/** Empty directories only. Sockets and approval evidence are never restored, and the applications get a new credential. */
async function restoreVolatile(host: Host): Promise<Result<void, DeployError>> {
  const root = "/run/fusion/stage";
  const restored = await host(`systemd-tmpfiles --create ${q(TMPFILES)}\n` +
    ([["deployment", "10001:11003:750"], ["service", "0:11006:750"], ["approval", "0:11007:750"]] as const).map(([name, expected]) =>
      `test "$(stat -c '%u:%g:%a' ${q(`${root}/${name}`)})" = ${expected}\n`).join(""), "restore-volatile-directories");
  return restored.kind === "error" ? restored : ok(undefined);
}

async function startDatabase(host: Host, lease: Lease, postgres: string): Promise<Result<void, DeployError>> {
  const started = await host(lock(ownerGuard(lease) + `docker start ${q(postgres)} >/dev/null\nfor attempt in $(seq 1 60); do\n` +
    `  if test "$(docker inspect --format '{{.State.Health.Status}}' ${q(postgres)})" = healthy; then exit 0; fi\n  sleep 2\ndone\nexit 1`), "start-database", undefined, 180_000);
  return started.kind === "error" ? started : ok(undefined);
}

/** Both public hostnames through this host's own Caddy with normal certificate checks, before or after DNS moves here. */
async function localIngress(host: Host, origins: StagingOrigins, head: Snapshot["head"]): Promise<Result<void, DeployError>> {
  const authenticated = await privateApi(host);
  if (authenticated.kind === "error") return authenticated;
  const app = new URL(origins.app).hostname, wallet = new URL(origins.wallet).hostname;
  const request = (method: string, params: unknown[]) => q(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  const curl = `curl -q --noproxy '*' --silent --max-time 20 --resolve ${q(`${app}:443:127.0.0.1`)} --resolve ${q(`${wallet}:443:127.0.0.1`)}`;
  const call = (method: string, params: unknown[]) => `${curl} --fail -H 'content-type: application/json' --data ${request(method, params)} ${q(origins.wallet)}`;
  const answer = await jsonCommand(host, `chain=$(${call("eth_chainId", [])})\nblock=$(${call("eth_getBlockByNumber", [head.number, false])})\n` +
    `app=$(${curl} --fail ${q(origins.app + "/api/config")})\n` +
    `printf '{"chain":%s,"block":%s,"app":%s}' "$chain" "$block" "$app"`, "local-ingress");
  if (answer.kind === "error") return answer;
  const { value } = answer;
  if (!record(value) || !record(value.chain) || value.chain.result !== "0x7a69" || !record(value.block) || !record(value.block.result) ||
    String(value.block.result.hash).toLowerCase() !== head.hash) return err({ code: "LOCAL_WALLET_ORIGIN_MISMATCH" });
  return applicationReady(value.app, origins);
}
/** Answers that must close forwarding at once: another chain, an API open to everyone, or an application for another chain or wallet. */
const INGRESS_FATAL = ["LOCAL_WALLET_ORIGIN_MISMATCH", "SERVICE_API_AUTH_REQUIRED", "STAGING_APP_CONFIGURATION_MISMATCH"];

async function resume(host: Host, lease: Lease, saved: ShutdownRecord): Promise<Result<void, DeployError>> {
  const { containers: previous, runtime, state } = saved;
  // The resumed node is a new instance. Its index is rebuilt in a generation no earlier process used.
  const generation = "g" + createHash("sha256").update(lease.owner).digest("hex").slice(0, 16);
  const deployed = compose(deployComposeFiles(saved.installation.current), previous.backend.imageId);
  const volatile = await restoreVolatile(host);
  if (volatile.kind === "error") return volatile;
  report("database", "starting");
  const database = await startDatabase(host, lease, previous.postgres.id);
  if (database.kind === "error") return database;
  const system = await databaseSystem(host, previous.postgres.id);
  if (system.kind === "error") return system;
  if (system.value !== saved.databaseSystem) return err({ code: "DATABASE_IDENTITY_CHANGED" });

  report("anvil", "starting", { generation });
  // The stopped clients still reference the old Anvil namespace and must leave before it is recreated.
  const started = await host(lock(ownerGuard(lease) + selectGeneration(generation) +
    [previous.ingress, previous.frontend, previous.backend, previous.ponder, previous.reader].map(item => `docker rm ${q(item.id)} >/dev/null\n`).join("") + up(deployed, "anvil")),
  "start-anvil", undefined, 700_000);
  if (started.kind === "error") return started;
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const [anvil, ...others] = inspected.value.filter(container => container.service === "anvil" && container.running);
  if (!anvil || others.length || anvil.imageId !== previous.anvil.imageId) return err({ code: "RESUMED_ANVIL_IDENTITY_INVALID" });
  const after = await probeUntilReady(host, anvil.id, runtime, state.head.number);
  if (after.kind === "error") return after;
  const preserved = chainPreserved(state, after.value);
  if (preserved.kind === "error") return preserved;
  report("anvil", "verified", { head: after.value.head.number });

  const applications = await host(lock(ownerGuard(lease) + indexedApplications(deployed, releaseId(saved.installation.current))), "start-applications", undefined, 1_500_000);
  if (applications.kind === "error") return applications;
  const local = await untilReady(() => proof(host, anvil.id, state.head.number), { code: "STAGING_RUNTIME_NOT_READY" });
  if (local.kind === "error") return local;
  if (local.value.indexGeneration !== generation || local.value.checkpointHash !== state.head.hash ||
    runtimePreserved(runtime, local.value.runtime).kind === "error") return err({ code: "FORK_STATE_CHANGED_DURING_RESTART" });
  report("applications", "verified", { generation });

  const ingress = await host(lock(ownerGuard(lease) + up(deployed, "caddy")), "start-ingress", undefined, 150_000);
  if (ingress.kind === "error") return ingress;
  const open = await untilReady(() => localIngress(host, saved.origins, state.head), { code: "INGRESS_NOT_READY" }, INGRESS_FATAL);
  if (open.kind === "error") return open;
  const serving = await observe(host);
  return serving.kind === "error" ? serving : ok(undefined);
}

/** Daily. Another writer's lease wins: it issues a credential itself, and a later run has days to spare. */
export async function renew(host: Host): Promise<Result<void, DeployError>> {
  const renewed = await host(lock(`test ! -e ${q(ACTIVE)}\n` + renewCredential), "renew-credential", undefined, 700_000);
  report("renew", renewed.kind === "ok" ? "extended" : "failed", renewed.kind === "error" ? renewed.error : {});
  return renewed.kind === "error" ? renewed : ok(undefined);
}

/** Resumes a verified clean shutdown, confirms a runtime that already serves, or leaves traffic closed. */
export async function boot(host: Host): Promise<Result<BootOutcome, DeployError>> {
  const lease = await takeLease(host, "boot");
  if (lease.kind === "error") return lease;
  const result = await start(host, lease.value);
  report("boot", result.kind === "ok" ? result.value : "refused", result.kind === "error" ? result.error : {});
  const released = await releaseLease(host, lease.value);
  return result.kind === "ok" && released.kind === "error" ? released : result;
}

async function start(host: Host, lease: Lease): Promise<Result<BootOutcome, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  if (inspected.value.some(container => container.service === "anvil" && container.running)) {
    // After an operator's installation or recovery the unit only takes over the shutdown of what already runs.
    const serving = await observe(host);
    if (serving.kind === "error") return serving;
    const cleared = await host(lock(ownerGuard(lease) + `rm -f ${q(SHUTDOWN_RECORD)}`), "clear-shutdown-record");
    return cleared.kind === "error" ? cleared : ok("already-serving");
  }
  const saved = await consumeRecord(host, lease, inspected.value);
  if (saved.kind === "error") {
    // Operator recovery needs the database. It is private, and starting it admits no traffic.
    const [postgres] = inspected.value.filter(container => container.service === "postgres");
    if (postgres && !postgres.running) await startDatabase(host, lease, postgres.id);
    return saved;
  }
  const resumed = await resume(host, lease, saved.value);
  if (resumed.kind === "ok") return ok("resumed");
  const closed = await stopServices(host, lease, [...CLIENTS, "anvil"]);
  return closed.kind === "error" ? err({ code: "BOOT_CLOSE_FAILED", operation: resumed.error.code }) : resumed;
}
