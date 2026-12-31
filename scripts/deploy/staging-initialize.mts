#!/usr/bin/env node
/** Operator-run first installation of staging on a prepared, empty host, and the first demo batch afterwards.
 * No workflow, release or boot runs this. It refuses a host with any trace of an earlier installation, and
 * once it has created state it never deletes or repeats it: an unfinished installation keeps its lease
 * until an operator reconciles it (docs/architecture/LIGHTSAIL-DEPLOYMENT.md#fresh-installation). */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { parseUpstream } from "./staging-anvil-env.mjs";
import { chainReady, restartOverride } from "./staging-anvil-policy.mjs";
import { ACTIVE, ROOT_ENV, applicationReady, armBootUnit, bindings, cancelOperations, cancellation, command, compose, containers, credentialRelease,
  deployComposeFiles, hostAdapter, installHostRuntime, jsonCommand, lock, privateApi, proof, publicIngress, pullReleaseImage, uploadSources, writeRemote,
  type Host } from "./staging-host.mjs";
import { STAGING_PIN, TEMPLATES, emptyHost, emptyHostGuard, hostFacts, parseIndexUpstream, roleSettings, seedIdentity, seedInputs,
  type RoleFile, type SeedInputs, type Templates } from "./staging-initialize-policy.mjs";
import { APPLICATIONS, COMPOSE_PROJECT, HOST_ROOT, INGRESS_IMAGE, POSTGRES_IMAGE, VOLUMES, configuredOrigins, imageDigest, imageId, parseHandoff, releaseId,
  revision, shellQuote as q, transactionId, verifyTopology, type Container, type DeployError, type Handoff, type RuntimeProof, type StagingOrigins } from "./staging-policy.mjs";
import { appendBatch, recoverRelease, servingSnapshot } from "./staging-release.mjs";
import { indexedApplications, probeUntilReady, untilReady, up } from "./staging-runtime.mjs";

/** Archive keys, read from the operator's environment once and removed from it before any child process starts. */
const UPSTREAM = "STAGING_BASE_FORK_UPSTREAM_RPC_URL", INDEX_UPSTREAM = "STAGING_PONDER_BASE_RPC_URL";
/** Contract deployment and funding read cold archive state through one paced connection. */
const BOOTSTRAP_TIMEOUT_SECONDS = 60 * 60;

export interface InstallRequest { sha: string; image: string; transaction: string; origins: StagingOrigins; settings: RoleFile[]; seed: SeedInputs }

type Phase = "preparing" | "prepared" | "initializing" | "started" | "committed" | "retired" | "failed";
const installationDirectory = ({ sha, transaction }: InstallRequest) => `${HOST_ROOT}/releases/${sha}-${transaction}`;
const ownerGuard = ({ transaction }: InstallRequest) => `test "$(cat ${q(ACTIVE)})" = ${q(transaction)}\n`;
const setPhase = (request: InstallRequest, phase: Phase) => `printf '%s\\n' ${phase} > ${q(installationDirectory(request) + "/phase")}\n`;
const installedCompose = (request: InstallRequest) => compose(deployComposeFiles(installationDirectory(request)), request.image);
const report = (operation: string, status: string, details: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ check: "staging-initialize", operation, status, ...details }));
const done = (result: Result<unknown, DeployError>): Result<void, DeployError> => result.kind === "error" ? result : ok(undefined);

async function begin(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const facts = await host(hostFacts + "facts", "host-facts");
  if (facts.kind === "error") return facts;
  const empty = emptyHost(facts.value);
  if (empty.kind === "error") return empty;
  const directory = installationDirectory(request);
  return done(await host(lock(emptyHostGuard + `mkdir -m 700 ${q(directory)}\nmkdir -m 700 ${q(directory + "/deploy")}\n` + setPhase(request, "preparing") +
    `printf '%s\\n' ${q(request.transaction)} > ${q(ACTIVE)}\nln -s ${q(HOST_ROOT + "/env")} ${q(directory + "/deploy/env")}`), "begin-installation"));
}

/** Files and images only. A failure up to here is retired, because nothing persistent exists yet. */
async function prepare(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const directory = installationDirectory(request);
  const uploaded = await uploadSources(host, directory);
  if (uploaded.kind === "error") return uploaded;
  const pulled = await pullReleaseImage(host, ownerGuard(request), directory, request.image, request.sha);
  if (pulled.kind === "error") return pulled;
  const others = await host(lock(ownerGuard(request) + [POSTGRES_IMAGE, INGRESS_IMAGE].map(image =>
    `timeout --signal=TERM --kill-after=15s 300 docker pull ${q(image)} >/dev/null\n`).join("") + `cat ${q(directory + "/candidate.image-id")}`),
    "pull-service-images", undefined, 700_000);
  if (others.kind === "error") return others;
  const image = others.value.trim();
  if (!imageId(image)) return err({ code: "CANDIDATE_IMAGE_ID_INVALID" });
  const override = await writeRemote(host, directory + "/deploy/release.override.json",
    JSON.stringify(restartOverride({ anvil: image, backend: image }, releaseId(directory))) + "\n", "write-release-ledger");
  if (override.kind === "error") return override;
  return done(await host(lock(ownerGuard(request) + installHostRuntime(directory, request.image) + setPhase(request, "prepared")),
    "install-host-runtime", undefined, 120_000));
}

/** From this phase on the host holds state that only an operator may discard. */
async function configure(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const opened = await host(lock(ownerGuard(request) + setPhase(request, "initializing")), "open-installation");
  if (opened.kind === "error") return opened;
  for (const { name, secretContents } of request.settings) {
    const written = await writeRemote(host, ROOT_ENV + "/" + name, secretContents, "write-role-settings");
    if (written.kind === "error") return written;
  }
  return done(await host(lock(ownerGuard(request) + `${installedCompose(request)} --profile jobs config --quiet\n` + VOLUMES.map(name =>
    `docker volume create --label ${q("com.docker.compose.project=" + COMPOSE_PROJECT)} ${q(name)} >/dev/null\n`).join("")), "create-volumes"));
}

async function database(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const deployed = installedCompose(request), job = `${deployed} --profile jobs run --rm --no-deps -T`;
  return done(await host(lock(ownerGuard(request) + `${job} permissions\n` +
    `timeout --signal=TERM --kill-after=15s 330 ${deployed} up -d --no-deps --no-build --pull never --wait --wait-timeout 300 postgres\n` +
    // The installer's logins are used once. Later releases run without that file.
    `${job} db-bootstrap\nrm -f ${q(ROOT_ENV + "/db-bootstrap.env")}\n${job} migrate`), "initialize-database", undefined, 600_000));
}

/** Records the pin, starts Anvil without any public listener, then deploys the contracts and funds the accounts. */
async function fork(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const deployed = installedCompose(request), log = q(installationDirectory(request) + "/bootstrap.log");
  const started = await host(lock(ownerGuard(request) + `${deployed} run --rm --no-deps -T anvil node /app/scripts/demo/runtime.cts prepare-fork fresh ` +
    `${seedIdentity(request.seed)} ${q(JSON.stringify(request.seed.pin))}\n` + up(deployed, "anvil")), "start-fork", undefined, 700_000);
  if (started.kind === "error") return started;
  return done(await host(lock(ownerGuard(request) + `: > ${log}\nchmod 600 ${log}\n` +
    `timeout --signal=TERM --kill-after=60s ${BOOTSTRAP_TIMEOUT_SECONDS} ${deployed} --profile jobs run --rm --no-deps -T bootstrap >> ${log} 2>&1`),
    "bootstrap-contracts", undefined, (BOOTSTRAP_TIMEOUT_SECONDS + 120) * 1000));
}

async function indexing(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  return done(await host(lock(ownerGuard(request) + indexedApplications(installedCompose(request), releaseId(installationDirectory(request)))),
    "start-applications", undefined, 1_500_000));
}

const applicationSource = "fetch('http://web:3000/api/config', { redirect: 'error', signal: AbortSignal.timeout(20000) })" +
  ".then(async response => { if (!response.ok) throw new Error('config'); console.log(JSON.stringify(await response.json())); }).catch(() => { process.exitCode = 1; });";

async function runningService(host: Host, service: string): Promise<Result<Container, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const [found, ...extra] = inspected.value.filter(container => container.service === service && container.running);
  return found && !extra.length ? ok(found) : err({ code: "INSTALLED_CONTAINERS_INVALID", operation: service });
}

/** Everything a visitor depends on, checked from inside the host while no public port is open. */
async function verifyPrivately(host: Host, request: InstallRequest): Promise<Result<RuntimeProof, DeployError>> {
  const anvil = await runningService(host, "anvil");
  if (anvil.kind === "error") return anvil;
  const runtime = await untilReady(() => proof(host, anvil.value.id), { code: "STAGING_RUNTIME_NOT_READY" });
  if (runtime.kind === "error") return runtime;
  const { pin } = runtime.value.runtime;
  if (pin.blockNumber !== STAGING_PIN.blockNumber || pin.blockHash.toLowerCase() !== STAGING_PIN.blockHash) return err({ code: "FORK_PIN_MISMATCH" });
  const state = await probeUntilReady(host, anvil.value.id, runtime.value.runtime, runtime.value.head.number);
  if (state.kind === "error") return state;
  const ready = chainReady(state.value, runtime.value.runtime);
  if (ready.kind === "error") return ready;
  const closed = await privateApi(host);
  if (closed.kind === "error") return closed;
  const frontend = await runningService(host, "frontend");
  if (frontend.kind === "error") return frontend;
  const application = await untilReady(async () => {
    const configuration = await jsonCommand(host, `docker exec ${q(frontend.value.id)} node --input-type=commonjs -e ${q(applicationSource)}`, "application-configuration");
    return configuration.kind === "error" ? configuration : applicationReady(configuration.value, request.origins);
  }, { code: "STAGING_APP_UNREACHABLE" }, ["STAGING_APP_CONFIGURATION_MISMATCH"]);
  return application.kind === "error" ? application : runtime;
}

/** Caddy comes last. The finished installation must already satisfy the contract every release starts from. */
async function serve(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const runtime = await verifyPrivately(host, request);
  if (runtime.kind === "error") return runtime;
  const directory = installationDirectory(request);
  const ingress = await host(lock(ownerGuard(request) + up(installedCompose(request), "caddy") + setPhase(request, "started")), "start-ingress", undefined, 300_000);
  if (ingress.kind === "error") return ingress;
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value);
  if (topology.kind === "error") return topology;
  const config = await bindings(host, request.origins);
  if (config.kind === "error") return config;
  const credential = await credentialRelease(host);
  if (credential.kind === "error") return credential;
  if (credential.value !== releaseId(directory)) return err({ code: "CANDIDATE_CREDENTIAL_MISMATCH" });
  const { anvil, postgres, ingress: caddy } = topology.value;
  const bootstrap = await jsonCommand(host, `docker exec ${q(anvil.id)} cat /demo/bootstrap.json`, "seed-evidence");
  if (bootstrap.kind === "error") return bootstrap;
  const { manifest, generation } = runtime.value.runtime;
  return await writeRemote(host, directory + "/installation.json", JSON.stringify({ version: 1, sourceSha: request.sha, image: request.image,
    imageIds: { application: anvil.imageId, postgres: postgres.imageId, caddy: caddy.imageId }, seed: { ...request.seed, identity: seedIdentity(request.seed) },
    bootstrap: bootstrap.value, contracts: manifest.contracts, generation, indexGeneration: runtime.value.indexGeneration, head: runtime.value.head }, null, 2) + "\n",
    "write-installation-record");
}

async function commit(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const directory = installationDirectory(request), current = q(HOST_ROOT + "/current");
  const committed = await host(lock(ownerGuard(request) + `test "$(cat ${q(directory + "/phase")})" = started\ntest ! -e ${current}\ntest ! -L ${current}\n` +
    `printf '%s\\n' ${q(request.image)} > ${q(directory + "/image")}\nln -s ${q(directory)} ${current}\n` + setPhase(request, "committed") + `rm -f ${q(ACTIVE)}`), "commit-installation");
  if (committed.kind === "error") return committed;
  const { status, ...details } = await armBootUnit(host);
  report("boot-unit", status, details);
  return ok(undefined);
}

/** Before any state exists the attempt is withdrawn. Afterwards public access closes and the lease stays, so
 * no release, restart or second installation can touch what was created. */
async function abandon(host: Host, request: InstallRequest, stateful: boolean): Promise<Result<string, DeployError>> {
  const directory = installationDirectory(request);
  const result = stateful
    ? await host(lock(ownerGuard(request) + `${installedCompose(request)} stop --timeout 30 caddy\n` + setPhase(request, "failed")), "mark-installation-failed")
    // A refused start may not own a lease at all, and must not disturb another writer's.
    : await host(lock(`if test -f ${q(ACTIVE)} && test "$(cat ${q(ACTIVE)})" = ${q(request.transaction)}; then\nrm -rf -- ${q(directory + "/registry")}\n` +
      setPhase(request, "retired") + `rm -f ${q(ACTIVE)}\nfi`), "retire-installation");
  return result.kind === "error" ? result : ok(stateful ? "reconciliation-required" : "retired");
}

export async function installStaging(host: Host, request: InstallRequest): Promise<Result<void, DeployError>> {
  const steps = [["begin", begin], ["prepare", prepare], ["configure", configure], ["database", database], ["fork", fork], ["indexing", indexing],
    ["serve", serve], ["commit", commit]] as const;
  let stateful = false;
  for (const [name, run] of steps) {
    report(name, "running", { sourceSha: request.sha });
    if (name === "configure") stateful = true;
    let result: Result<void, DeployError>;
    try { result = await run(host, request); } catch { result = err({ code: "INSTALLATION_OPERATION_EXCEPTION", operation: name }); }
    if (result.kind === "ok") continue;
    report(name, "failed", result.error);
    const left = await abandon(host, request, stateful);
    report("recovery", left.kind === "ok" ? left.value : "unknown", { directory: installationDirectory(request) });
    return left.kind === "ok" ? result : err({ code: "INSTALLATION_RECOVERY_FAILED", operation: left.error.code });
  }
  report("install", "committed", { directory: installationDirectory(request), seed: seedIdentity(request.seed), next: "populate" });
  return ok(undefined);
}

/** The serving release, as the handoff its own batch step would have used. */
async function servingPlan(host: Host, origins: StagingOrigins, sha: string): Promise<Result<Handoff, DeployError>> {
  const serving = await servingSnapshot(host, origins);
  if (serving.kind === "error") return serving;
  const { snapshot } = serving.value;
  const transaction = releaseId(snapshot.current).slice(sha.length + 1);
  if (releaseId(snapshot.current) !== `${sha}-${transaction}` || !transactionId(transaction)) return err({ code: "RELEASE_NOT_CURRENT" });
  const image = await host(`cat ${q(snapshot.current + "/image")}`, "release-image");
  if (image.kind === "error") return image;
  return parseHandoff({ version: 1, sourceSha: sha, image: image.value.trim(), transaction, project: COMPOSE_PROJECT, before: snapshot });
}

/** Appends the serving release's demo batch, once both public origins reach this host. Its journal makes a repeat safe. */
export async function populateStaging(host: Host, origins: StagingOrigins, sha: string): Promise<Result<void, DeployError>> {
  const plan = await servingPlan(host, origins, sha);
  if (plan.kind === "error") return plan;
  const reachable = await publicIngress(host, origins, plan.value.before.head);
  return reachable.kind === "error" ? reachable : await appendBatch(host, plan.value);
}

/** After a lost connection: stops the serving release's batch job and releases the lease it held. */
export async function stopPopulation(host: Host, origins: StagingOrigins, sha: string): Promise<Result<void, DeployError>> {
  const plan = await servingPlan(host, origins, sha);
  return plan.kind === "error" ? plan : await recoverRelease(host, plan.value);
}

async function installRequest(sha: string, origins: StagingOrigins, secrets: { upstream?: string; index?: string }): Promise<Result<InstallRequest, DeployError>> {
  const image = process.env.RELEASE_IMAGE;
  if (!imageDigest(image)) return err({ code: "INVALID_INSTALLATION_IMAGE" });
  const upstream = parseUpstream(secrets.upstream);
  if (upstream.kind === "error") return upstream;
  const indexUpstream = parseIndexUpstream(secrets.index);
  if (indexUpstream.kind === "error") return err({ code: indexUpstream.error.code, operation: INDEX_UPSTREAM });
  const templates: Partial<Templates> = {};
  try { for (const name of TEMPLATES) templates[name] = await readFile(path.join("deploy", "env", "stage", name + ".env.example"), "utf8"); }
  catch { return err({ code: "INSTALLATION_SOURCE_MISSING" }); }
  const read = (name: keyof Templates) => templates[name] ?? "";
  const seed = seedInputs(sha, read("compose"));
  if (seed.kind === "error") return seed;
  const password = () => randomBytes(32).toString("hex");
  const settings = roleSettings({ origins, upstream: upstream.value, indexUpstream: indexUpstream.value,
    passwords: { admin: password(), ponder: password(), fusion: password(), migrator: password(), reader: password() },
    templates: { postgres: read("postgres"), "db-bootstrap": read("db-bootstrap"), migrate: read("migrate"), publish: read("publish"), ponder: read("ponder"),
      reader: read("reader"), backend: read("backend"), frontend: read("frontend"), compose: read("compose"), anvil: read("anvil") } });
  if (settings.kind === "error") return settings;
  return ok({ sha, image, transaction: `${Math.floor(Date.now() / 1000)}-1`, origins, settings: settings.value, seed: seed.value });
}

/** The operator's checkout supplies the deploy files, so it must be exactly the named commit from master. */
async function reviewedCheckout(sha: string): Promise<Result<void, DeployError>> {
  const head = await command("git", ["rev-parse", "HEAD"], "source-identity");
  if (head.kind === "error") return head;
  if (head.value.trim() !== sha) return err({ code: "INSTALLATION_SOURCE_SHA_MISMATCH" });
  const master = await command("git", ["merge-base", "--is-ancestor", sha, "origin/master"], "source-branch");
  if (master.kind === "error") return err({ code: "INSTALLATION_SOURCE_NOT_ON_MASTER" });
  const clean = await command("git", ["status", "--porcelain", "--", "deploy", "scripts", "packages"], "source-changes");
  if (clean.kind === "error") return clean;
  return clean.value.trim() === "" ? ok(undefined) : err({ code: "INSTALLATION_SOURCE_MODIFIED" });
}

async function main(): Promise<Result<void, DeployError>> {
  const secrets = { upstream: process.env[UPSTREAM], index: process.env[INDEX_UPSTREAM] };
  delete process.env[UPSTREAM];
  delete process.env[INDEX_UPSTREAM];
  const [operation, sha, ...extra] = process.argv.slice(2);
  const config = process.env.FUSION_SSH_CONFIG;
  if (extra.length || !revision(sha) || (operation !== "install" && operation !== "populate" && operation !== "stop-populate"))
    return err({ code: "INVALID_INSTALLATION_ARGUMENTS" });
  if (!config || !path.isAbsolute(config) || /[\r\n]/.test(config)) return err({ code: "SSH_CONFIG_REQUIRED" });
  const origins = configuredOrigins(process.env.STAGING_APP_ORIGIN, process.env.STAGING_WALLET_RPC_ORIGIN);
  if (origins.kind === "error") return origins;
  const reviewed = await reviewedCheckout(sha);
  if (reviewed.kind === "error") return reviewed;
  const host = hostAdapter(config);
  switch (operation) {
    case "install": {
      const request = await installRequest(sha, origins.value, secrets);
      return request.kind === "error" ? request : await installStaging(host, request.value);
    }
    case "populate": return await populateStaging(host, origins.value, sha);
    case "stop-populate": return await stopPopulation(host, origins.value, sha);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.on("SIGINT", cancelOperations);
  process.on("SIGTERM", cancelOperations);
  try {
    const result = await main();
    if (result.kind === "error") { console.error(JSON.stringify(result.error)); process.exitCode = 1; }
  } catch { console.error(JSON.stringify({ code: cancellation.signal.aborted ? "INSTALLATION_CANCELLED" : "STAGING_INSTALLATION_UNEXPECTED_FAILURE" })); process.exitCode = 1; }
  finally { process.removeListener("SIGINT", cancelOperations); process.removeListener("SIGTERM", cancelOperations); }
}
