#!/usr/bin/env node
/** Runner-side staging coordinator. Host commands only pull/run containers and
 * inspect the persistent runtime; they never build, test or initialize a fork. */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { APP_ORIGIN, COMPOSE_PROJECT, HOST_ROOT, VOLUMES,
  candidateAllowlist, composeOverride, configuredOrigins, coordinateRelease, imageDigest, imageId,
  parseHandoff, preservedRuntime, record, refusalHint, releasePath, revision,
  shellQuote as q, transactionId, verifyTopology,
  type DeployError, type Handoff, type Snapshot, type StagingOrigins } from "./staging-policy.mjs";
import { ACTIVE, DEPLOY_SOURCES, ROOT_ENV, bindings, cancelOperations, cancellation, command, compose, containers, deployComposeFiles, hostAdapter, lock, proof,
  publicIngress, writeRemote, type Host } from "./staging-host.mjs";
import { batchChanges } from "./batch-selection.mjs";
import { POPULATE_TIMEOUT_SECONDS, completedBatchBody, parseCompletedBatch, parsePopulateOutput, populateBody, populateEvidence, stopBatchJob,
  type BatchDecision, type BatchOutcome } from "./staging-populate.mjs";

export type { Host } from "./staging-host.mjs";

const ownerGuard = (plan: Handoff) => `test "$(cat ${q(ACTIVE)})" = ${q(plan.transaction)}\n`;
const releaseDirectory = (plan: Handoff) => `${HOST_ROOT}/releases/${plan.sourceSha}-${plan.transaction}`;
const sourceFiles = (plan: Handoff) => deployComposeFiles(releaseDirectory(plan));
const deployedCompose = (plan: Handoff) => compose([releaseDirectory(plan) + "/candidate.compose.json"], plan.image);

async function snapshot(host: Host, expected: StagingOrigins, checkpoint?: string, requireEnvironment = false): Promise<Result<{ snapshot: Snapshot; checkpointHash: string }, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value, requireEnvironment);
  if (topology.kind === "error") return topology;
  const config = await bindings(host, expected);
  if (config.kind === "error") return config;
  const current = await host(`test -L ${q(HOST_ROOT + "/current")}\nreadlink -e ${q(HOST_ROOT + "/current")}\nsha256sum ${q(HOST_ROOT + "/bin/anvil")}`, "host-release-identity");
  if (current.kind === "error") return current;
  const lines = current.value.trim().split("\n");
  const binarySha256 = lines[1]?.split(/\s+/)[0];
  if (lines.length !== 2 || !releasePath(lines[0]) || !binarySha256 || !/^[a-f0-9]{64}$/.test(binarySha256)) return err({ code: "HOST_RELEASE_IDENTITY_INVALID" });
  const runtime = await proof(host, topology.value.anvil.id, checkpoint);
  if (runtime.kind === "error") return runtime;
  return ok({ snapshot: { current: lines[0], containers: topology.value, binarySha256, ...config.value,
    runtime: runtime.value.runtime, head: runtime.value.head }, checkpointHash: runtime.value.checkpointHash });
}

async function preflight(host: Host, origins: StagingOrigins, sha: string, image: string, transaction: string, output: string): Promise<Result<void, DeployError>> {
  const idle = await host(`test ! -e ${q(ACTIVE)}\ndocker volume inspect ${VOLUMES.map(q).join(" ")} >/dev/null\n` +
    `test -f ${q(ROOT_ENV + "/compose.env")}\ntest -x ${q(HOST_ROOT + "/bin/anvil")}`, "host-preflight");
  if (idle.kind === "error") return idle;
  const current = await snapshot(host, origins);
  if (current.kind === "error") return current;
  const accessible = await publicIngress(current.value.snapshot.origins, current.value.snapshot.head);
  if (accessible.kind === "error") return accessible;
  const handoff: Handoff = { version: 1, sourceSha: sha, image, transaction, project: COMPOSE_PROJECT, before: current.value.snapshot };
  const parsed = parseHandoff(handoff);
  if (parsed.kind === "error") return parsed;
  try {
    await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
    await writeFile(output, JSON.stringify(parsed.value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if (!process.env.GITHUB_OUTPUT) return err({ code: "GITHUB_OUTPUT_REQUIRED" });
    await appendFile(process.env.GITHUB_OUTPUT, `backend_origin=${handoff.before.origins.backend}\nwallet_rpc_origin=${handoff.before.origins.wallet}\nsource_sha=${sha}\n`);
    console.log(JSON.stringify({ check: "staging-preflight", status: "passed", sourceSha: sha, generation: handoff.before.runtime.generation,
      preservedAnvilImage: handoff.before.containers.anvil.imageId, backendOrigin: handoff.before.origins.backend, walletOrigin: handoff.before.origins.wallet }));
    return ok(undefined);
  } catch { return err({ code: "HANDOFF_WRITE_FAILED" }); }
}

function preservedGuard(plan: Handoff): string {
  return [plan.before.containers.anvil, plan.before.containers.ingress].map(container =>
    `test "$(docker inspect --format '{{.Id}} {{.Image}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Running}}' ${q(container.id)})" = ` +
    q(`${container.id} ${container.imageId} ${container.startedAt} ${container.restarts} true`)).join("\n") + "\n";
}

async function prepare(host: Host, plan: Handoff, candidate: string, previous: string): Promise<Result<void, DeployError>> {
  const allowed = candidateAllowlist(plan.before, candidate, previous);
  if (allowed.kind === "error") return allowed;
  const current = await snapshot(host, plan.before.origins, plan.before.head.number);
  if (current.kind === "error") return current;
  const unchanged = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
  if (unchanged.kind === "error") return unchanged;
  if (current.value.snapshot.current !== plan.before.current || current.value.snapshot.containers.backend.id !== plan.before.containers.backend.id ||
    current.value.snapshot.containers.gateway.id !== plan.before.containers.gateway.id ||
    JSON.stringify(current.value.snapshot.authorizedDeployments) !== JSON.stringify(plan.before.authorizedDeployments)) return err({ code: "STAGING_CHANGED_AFTER_PREFLIGHT" });
  const directory = releaseDirectory(plan);
  const begin = await host(lock(`test ! -e ${q(ACTIVE)}\n${preservedGuard(plan)}` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}\n` +
    `mkdir -m 700 ${q(directory)}\nmkdir -m 700 ${q(directory + "/deploy")}\n` +
    `printf '%s\\n' preparing > ${q(directory + "/phase")}\n` +
    `printf '%s\\n' ${q(plan.transaction)} > ${q(ACTIVE)}\n` +
    `cp -p ${q(ROOT_ENV + "/gateway.env")} ${q(directory + "/previous.gateway.env")}\n` +
    `if test -e ${q(HOST_ROOT + "/previous")}; then test -L ${q(HOST_ROOT + "/previous")}; readlink -e ${q(HOST_ROOT + "/previous")} > ${q(directory + "/previous-pointer")}; else : > ${q(directory + "/previous-pointer")}; fi\n` +
    `ln -s ${q(HOST_ROOT + "/env")} ${q(directory + "/deploy/env")}`), "begin-release");
  if (begin.kind === "error") return begin;
  // Caddy keeps running from the file it was started with; a changed Caddyfile or
  // ingress image takes effect only through the manual runtime restart.
  for (const filename of DEPLOY_SOURCES) {
    let contents: string;
    try { contents = await readFile(path.join("deploy", filename), "utf8"); }
    catch { return err({ code: "RELEASE_SOURCE_MISSING" }); }
    const written = await writeRemote(host, directory + "/deploy/" + filename, contents, "upload-compose");
    if (written.kind === "error") return written;
  }
  const override = composeOverride(plan.before, plan.image);
  const priorOverride = composeOverride(plan.before, plan.before.containers.backend.imageId);
  if (!record(priorOverride.services) || !record(priorOverride.services.gateway) || !record(priorOverride.services.backend)) return err({ code: "ROLLBACK_CONFIG_INVALID" });
  priorOverride.services.gateway.image = plan.before.containers.gateway.imageId;
  // Rollback retains the previous image's exact environment, including legacy APP_ENV-only deployments.
  delete priorOverride.services.backend.environment;
  delete priorOverride.services.gateway.environment;
  for (const [filename, contents] of [
    ["deploy/release.override.json", JSON.stringify(override)],
    ["previous.override.json", JSON.stringify(priorOverride)],
    ["handoff.json", JSON.stringify(plan)],
    ["frontend.json", JSON.stringify({ version: 1, sourceSha: plan.sourceSha, deploymentId: candidate, previousDeploymentId: previous, origin: APP_ORIGIN })],
  ]) {
    const written = await writeRemote(host, directory + "/" + filename, contents + "\n", "write-release-ledger");
    if (written.kind === "error") return written;
  }
  const previousFiles = [...plan.before.containers.backend.configFiles, directory + "/previous.override.json"];
  const saved = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `${compose(previousFiles, plan.before.containers.backend.imageRef)} config --format json > ${q(directory + "/previous.compose.json")}\n` +
    `chmod 600 ${q(directory + "/previous.compose.json")}\n` +
    `${compose(sourceFiles(plan), plan.image)} config --quiet`), "snapshot-compose");
  if (saved.kind === "error") return saved;
  const token = process.env.GHCR_TOKEN, actor = process.env.GITHUB_ACTOR;
  if (!token || !actor || !/^[A-Za-z0-9_-]+(?:\[bot\])?$/.test(actor)) return err({ code: "GHCR_CREDENTIAL_REQUIRED" });
  const imageRevisionFormat = '{{index .Config.Labels "org.opencontainers.image.revision"}}';
  const pulled = await host(lock(ownerGuard(plan) +
    `mkdir -m 700 ${q(directory + "/registry")}\ntrap ${q("rm -rf -- " + q(directory + "/registry"))} EXIT\n` +
    `docker --config ${q(directory + "/registry")} login ghcr.io --username ${q(actor)} --password-stdin >/dev/null\n` +
    `timeout --signal=TERM --kill-after=15s 600 docker --config ${q(directory + "/registry")} pull ${q(plan.image)} >/dev/null\n` +
    `test "$(docker image inspect --format ${q(imageRevisionFormat)} ${q(plan.image)})" = ${q(plan.sourceSha)}\n` +
    `docker image inspect --format '{{.Id}}' ${q(plan.image)} > ${q(directory + "/candidate.image-id")}\n` +
    `printf '%s\\n' prepared > ${q(directory + "/phase")}`), "pull-validated-image", token + "\n", 800_000);
  return pulled.kind === "error" ? pulled : ok(undefined);
}

function setAllowlist(ids: string[]): string {
  return `awk -v ids=${q(ids.join(","))} ${q('BEGIN { found=0 } /^STAGE_DEPLOYMENT_IDS=/ { print "STAGE_DEPLOYMENT_IDS=" ids; found++; next } { print } END { if(found != 1) exit 1 }')} ` +
    `${q(ROOT_ENV + "/gateway.env")} > ${q(ROOT_ENV + "/gateway.env.next")}\n` +
    `chmod 600 ${q(ROOT_ENV + "/gateway.env.next")}\nmv -f ${q(ROOT_ENV + "/gateway.env.next")} ${q(ROOT_ENV + "/gateway.env")}\n`;
}

async function apply(host: Host, plan: Handoff, candidate: string, previous: string): Promise<Result<void, DeployError>> {
  const allowed = candidateAllowlist(plan.before, candidate, previous);
  if (allowed.kind === "error") return allowed;
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = prepared\n` +
    `printf '%s\\n' applying > ${q(directory + "/phase")}\n` +
    `${compose([directory + "/previous.compose.json"], plan.before.containers.backend.imageId)} stop --timeout 90 gateway backend\n` +
    setAllowlist(allowed.value) +
    `${compose(sourceFiles(plan), plan.image)} config --format json > ${q(directory + "/candidate.compose.json")}\n` +
    `timeout --signal=TERM --kill-after=15s 330 ${deployedCompose(plan)} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend\n` +
    `timeout --signal=TERM --kill-after=15s 120 ${deployedCompose(plan)} up -d --no-deps --no-build --pull never --force-recreate gateway\n` +
    `printf '%s\\n' applied > ${q(directory + "/phase")}`), "apply-application-containers", undefined, 800_000);
  if (result.kind === "error") return result;
  return await verify(host, plan, allowed.value);
}

async function verify(host: Host, plan: Handoff, expectedIds: string[]): Promise<Result<void, DeployError>> {
  const candidateImage = await host(`cat ${q(releaseDirectory(plan) + "/candidate.image-id")}`, "candidate-image-identity");
  if (candidateImage.kind === "error") return candidateImage;
  const expectedImage = candidateImage.value.trim();
  if (!imageId(expectedImage)) return err({ code: "CANDIDATE_IMAGE_ID_INVALID" });
  let last: DeployError = { code: "RELEASE_NOT_READY" };
  const deadline = Date.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 18 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const current = await snapshot(host, plan.before.origins, plan.before.head.number, true);
    if (current.kind === "ok") {
      const preserved = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
      if (preserved.kind === "error") return preserved;
      const running = current.value.snapshot;
      if (running.containers.backend.imageId !== expectedImage || running.containers.gateway.imageId !== expectedImage)
        return err({ code: "CANDIDATE_CONTAINER_IMAGE_MISMATCH" });
      if (JSON.stringify(running.authorizedDeployments) !== JSON.stringify(expectedIds)) return err({ code: "CANDIDATE_ALLOWLIST_MISMATCH" });
      const ingress = await publicIngress(running.origins, running.head);
      if (ingress.kind === "ok") return ingress;
      last = ingress.error;
    } else last = current.error;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

async function finalize(host: Host, plan: Handoff, candidate: string): Promise<Result<void, DeployError>> {
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = applied\n` +
    `printf '%s\\n' finalizing > ${q(directory + "/phase")}\n` + setAllowlist([candidate]) +
    `${compose(sourceFiles(plan), plan.image)} config --format json > ${q(directory + "/candidate.compose.json")}\n` +
    `timeout --signal=TERM --kill-after=15s 120 ${deployedCompose(plan)} up -d --no-deps --no-build --pull never --force-recreate gateway\n` +
    `printf '%s\\n' finalized > ${q(directory + "/phase")}`), "finalize-gateway-authorization", undefined, 800_000);
  return result.kind === "error" ? result : await verify(host, plan, [candidate]);
}

async function commit(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = finalized\n` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}\n` +
    `printf '%s\\n' ${q(plan.image)} > ${q(directory + "/image")}\n` +
    `ln -s ${q(plan.before.current)} ${q(HOST_ROOT + "/previous.next-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/previous.next-" + plan.transaction)} ${q(HOST_ROOT + "/previous")}\n` +
    `ln -s ${q(directory)} ${q(HOST_ROOT + "/current.next-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/current.next-" + plan.transaction)} ${q(HOST_ROOT + "/current")}\n` +
    `printf '%s\\n' committed > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "commit-release");
  return result.kind === "error" ? result : ok(undefined);
}

/** After commit: append this commit's demo batch under its own lease. A failure leaves the committed
 * application in place; the lease is released (stopping the job) on every path. */
async function populate(host: Host, plan: Handoff): Promise<Result<BatchOutcome, DeployError>> {
  const directory = releaseDirectory(plan);
  const lease = await host(lock(`test ! -e ${q(ACTIVE)}\n${preservedGuard(plan)}` +
    `test "$(cat ${q(directory + "/phase")})" = committed\n` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(directory)}\n` +
    `printf '%s\\n' ${q(plan.transaction)} > ${q(ACTIVE)}`), "lease-demo-batch");
  if (lease.kind === "error") return lease;
  const job = await host(ownerGuard(plan) + preservedGuard(plan) +
    populateBody(compose(sourceFiles(plan), plan.image), directory, plan.sourceSha, plan.before.origins.wallet),
    "populate-demo-batch", undefined, (POPULATE_TIMEOUT_SECONDS + 180) * 1000);
  const released = await host(lock(ownerGuard(plan) + stopBatchJob(plan.sourceSha) + `rm -f ${q(ACTIVE)}`), "release-demo-batch-lease");
  if (job.kind === "error") return job;
  if (released.kind === "error") return released;
  return parsePopulateOutput(job.value, plan.sourceSha);
}

/** Files that differ between two commits, with a rename as both of its paths. NUL-separated, so git quotes no name. */
async function changedFiles(base: string, head: string, repository = "."): Promise<Result<string[], DeployError>> {
  const diff = await command("git", ["-C", repository, "diff", "--name-only", "--no-renames", "-z", base, head, "--"], "compare-batch-commits");
  return diff.kind === "error" ? diff : ok(diff.value.split("\0").filter(Boolean));
}

/** Compares with the last completed batch, not the previous release, so a skipped or failed batch never hides a needed one. */
async function decideBatch(host: Host, plan: Handoff, compare: typeof changedFiles): Promise<BatchDecision> {
  const output = await host(completedBatchBody(plan.before.containers.anvil.id), "last-completed-batch");
  const state = output.kind === "error" ? output : parseCompletedBatch(output.value);
  if (state.kind === "error") return { kind: "run", reason: "COMPLETED_BATCH_UNREADABLE", code: state.error.code };
  if (!state.value.historyBounded) return { kind: "skip", reason: "ANVIL_HISTORY_UNBOUNDED" };
  const { completed } = state.value;
  if (completed.kind === "none") return { kind: "run", reason: "NO_COMPLETED_BATCH" };
  const since = completed.value;
  const files = await compare(since, plan.sourceSha);
  if (files.kind === "error") return { kind: "run", reason: "COMMITS_NOT_COMPARABLE", since, code: files.error.code };
  const changes = batchChanges(files.value);
  return changes.length ? { kind: "run", reason: "DEMO_CHANGED", since, changedFiles: changes.length, examples: changes.slice(0, 10) }
    : { kind: "skip", reason: "DEMO_UNCHANGED", since };
}

/** The batch step's result: an error fails the workflow, while the committed release stays deployed. */
async function appendBatch(host: Host, plan: Handoff, compare = changedFiles): Promise<Result<void, DeployError>> {
  const verdict = await decideBatch(host, plan, compare);
  const { kind, ...decision } = verdict;
  console.log(JSON.stringify({ check: "staging-populate", status: kind === "skip" ? "skipped" : "running", sourceSha: plan.sourceSha, ...decision }));
  if (verdict.kind === "skip") {
    console.log(verdict.reason === "DEMO_UNCHANGED"
      ? "::notice title=Demo batch skipped::Contracts and demo code are unchanged since the last completed batch."
      : "::warning title=Demo batch skipped::Anvil still runs without a history limit. Run the workflow Restart staging Anvil with reason version, then rerun this one.");
    return ok(undefined);
  }
  let batch: Result<BatchOutcome, DeployError>;
  try { batch = await populate(host, plan); } catch { batch = err({ code: "POPULATE_EXCEPTION" }); }
  const evidence = populateEvidence(plan.sourceSha, batch);
  console.log(JSON.stringify(evidence));
  if (evidence.status === "complete") return ok(undefined);
  console.log(`::error title=Demo batch failed::Staging is deployed at ${plan.sourceSha}. Only its demo batch failed: ${evidence.code} (phase ${evidence.phase}).`);
  return err({ code: "DEMO_BATCH_FAILED", operation: evidence.code });
}

async function phase(host: Host, plan: Handoff): Promise<Result<string, DeployError>> {
  const result = await host(`if test -f ${q(releaseDirectory(plan) + "/phase")}; then cat ${q(releaseDirectory(plan) + "/phase")}; else printf '%s\\n' absent; fi`, "release-phase");
  if (result.kind === "error") return result;
  const value = result.value.trim();
  return ["absent", "preparing", "prepared", "applying", "applied", "finalizing", "finalized", "committed", "rolling-back", "rolled-back"].includes(value)
    ? ok(value) : err({ code: "UNKNOWN_RELEASE_PHASE" });
}

async function rollbackHost(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const state = await phase(host, plan);
  if (state.kind === "error") return state;
  if (["absent", "rolled-back"].includes(state.value)) return ok(undefined);
  const directory = releaseDirectory(plan);
  if (state.value === "committed") return ok(undefined);
  if (["preparing", "prepared"].includes(state.value)) {
    const result = await host(lock(ownerGuard(plan) + `rm -rf -- ${q(directory + "/registry")}\nprintf '%s\\n' rolled-back > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "retire-unapplied-release");
    return result.kind === "error" ? result : ok(undefined);
  }
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const expected = await host(`cat ${q(directory + "/candidate.image-id")}`, "rollback-image-identity");
  if (expected.kind === "error") return expected;
  const candidateImage = expected.value.trim();
  if (!imageId(candidateImage)) return err({ code: "ROLLBACK_CANDIDATE_ID_INVALID" });
  for (const service of ["backend", "gateway"] as const) {
    const current = inspected.value.filter(container => container.service === service);
    if (current.length > 1 || current.some(container => ![candidateImage, plan.before.containers[service].imageId].includes(container.imageId) ||
      container.networkMode !== "container:" + plan.before.containers.anvil.id)) return err({ code: "ROLLBACK_CONTAINER_OWNERSHIP_CHANGED" });
  }
  const previousCompose = compose([directory + "/previous.compose.json"], plan.before.containers.backend.imageId);
  const restored = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `current=$(readlink -e ${q(HOST_ROOT + "/current")})\n` +
    `test "$current" = ${q(plan.before.current)} || test "$current" = ${q(directory)}\n` +
    `rm -rf -- ${q(directory + "/registry")}\n` +
    `printf '%s\\n' rolling-back > ${q(directory + "/phase")}\n` +
    `${previousCompose} stop --timeout 90 gateway backend\n` +
    `cp ${q(directory + "/previous.gateway.env")} ${q(ROOT_ENV + "/gateway.env.next")}\nchmod 600 ${q(ROOT_ENV + "/gateway.env.next")}\n` +
    `mv -f ${q(ROOT_ENV + "/gateway.env.next")} ${q(ROOT_ENV + "/gateway.env")}\n` +
    `timeout --signal=TERM --kill-after=15s 330 ${previousCompose} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend\n` +
    `timeout --signal=TERM --kill-after=15s 120 ${previousCompose} up -d --no-deps --no-build --pull never --force-recreate gateway\n` +
    `current=$(readlink -e ${q(HOST_ROOT + "/current")})\n` +
    `test "$current" = ${q(plan.before.current)} || test "$current" = ${q(directory)}\n` +
    `ln -s ${q(plan.before.current)} ${q(HOST_ROOT + "/current.rollback-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/current.rollback-" + plan.transaction)} ${q(HOST_ROOT + "/current")}\n` +
    `prior=$(cat ${q(directory + "/previous-pointer")})\n` +
    `if test -n "$prior"; then case "$prior" in /opt/base-stock/releases/*) ;; *) exit 1;; esac; ` +
    `ln -s "$prior" ${q(HOST_ROOT + "/previous.rollback-" + plan.transaction)}; mv -Tf ${q(HOST_ROOT + "/previous.rollback-" + plan.transaction)} ${q(HOST_ROOT + "/previous")}; ` +
    `elif test "$(readlink ${q(HOST_ROOT + "/previous")} 2>/dev/null || true)" = ${q(plan.before.current)}; then rm ${q(HOST_ROOT + "/previous")}; fi`), "restore-previous-containers", undefined, 800_000);
  if (restored.kind === "error") return restored;
  let last: DeployError = { code: "ROLLBACK_RUNTIME_NOT_READY" };
  const deadline = Date.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 18 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const current = await snapshot(host, plan.before.origins, plan.before.head.number);
    if (current.kind === "ok") {
      const preserved = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
      if (preserved.kind === "error") return preserved;
      if ((["backend", "gateway"] as const).some(service => current.value.snapshot.containers[service].imageId !== plan.before.containers[service].imageId) ||
        JSON.stringify(current.value.snapshot.authorizedDeployments) !== JSON.stringify(plan.before.authorizedDeployments))
        return err({ code: "ROLLBACK_IMAGE_OR_AUTHORIZATION_MISMATCH" });
      const done = await host(lock(ownerGuard(plan) + `printf '%s\\n' rolled-back > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "record-rollback");
      return done.kind === "error" ? done : ok(undefined);
    }
    last = current.error;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

async function frontend(operation: "activate" | "rollback" | "verify", plan: Handoff, candidate: string, previous: string): Promise<Result<void, DeployError>> {
  const script = operation === "verify" ? "scripts/ci/vercel-staging-smoke.mts" : "scripts/ci/vercel-deploy.mts";
  const args = operation === "verify" ? ["release-alias", candidate, plan.sourceSha] : [operation, candidate, plan.sourceSha, previous];
  const environment: NodeJS.ProcessEnv = { ...process.env, FUSION_COORDINATED_RECOVERY: "1" };
  for (const key of Object.keys(environment)) if (key.startsWith("AWS_") || key === "GHCR_TOKEN" || key === "BASE_FORK_UPSTREAM_RPC_URL") delete environment[key];
  const result = await command(process.execPath, ["--import", "./scripts/register.mjs", script, ...args], "vercel-" + operation, undefined, 12 * 60_000, environment);
  return result.kind === "error" ? result : ok(undefined);
}

async function recover(
  host: Host, plan: Handoff, candidate: string, previous: string,
  restoreAlias: () => Promise<Result<void, DeployError>> = () => frontend("rollback", plan, candidate, previous),
): Promise<Result<void, DeployError>> {
  const current = await phase(host, plan);
  if (current.kind === "error") return current;
  if (current.value === "absent") return ok(undefined);
  if (current.value === "rolled-back") {
    // Host rollback can succeed after Vercel rollback failed. Its durable phase
    // proves only that the containers were restored, not that the alias was.
    const owned = await host(lock(`if test -e ${q(ACTIVE)}; then ${ownerGuard(plan)}fi\n` +
      `test "$(cat ${q(releaseDirectory(plan) + "/phase")})" = rolled-back\n` +
      `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}`), "verify-recovery-ownership");
    if (owned.kind === "error") return owned;
    // The existing helper restores only candidate -> previous, accepts an
    // already-restored alias, and refuses an unrelated deployment's handover.
    const alias = await restoreAlias();
    if (alias.kind === "error") return alias;
    console.log(JSON.stringify({ check: "staging-recovery", phase: "rolled-back", deploymentId: previous, status: "alias-verified" }));
  }
  if (current.value === "committed" || current.value === "rolled-back") {
    // A committed release may still own the lease of its interrupted demo batch.
    const cleaned = await host(lock(`if test -e ${q(ACTIVE)}; then ${ownerGuard(plan)}${stopBatchJob(plan.sourceSha)}rm -f ${q(ACTIVE)}; fi\n` +
      `rm -rf -- ${q(releaseDirectory(plan) + "/registry")}`), "retire-completed-lease");
    return cleaned.kind === "error" ? cleaned : ok(undefined);
  }
  const alias = await restoreAlias();
  const runtime = await rollbackHost(host, plan);
  return runtime.kind === "error" ? runtime : alias;
}

async function main(): Promise<Result<void, DeployError>> {
  const [operation, filename, candidate, previous, ...extra] = process.argv.slice(2);
  const sha = process.env.GITHUB_SHA, image = process.env.RELEASE_IMAGE;
  const transaction = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  const temporary = process.env.RUNNER_TEMP, config = process.env.FUSION_SSH_CONFIG;
  if (extra.length || !filename || !temporary || !config || !path.resolve(config).startsWith(path.resolve(temporary) + path.sep) ||
    !path.resolve(filename).startsWith(path.resolve(temporary) + path.sep) ||
    !revision(sha) || !transactionId(transaction) || process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_EVENT_NAME !== "push" || process.env.GITHUB_REF !== "refs/heads/master" ||
    process.env.GITHUB_REPOSITORY !== "0xc0de42/base-stock-maxxing") return err({ code: "MASTER_RELEASE_CONTEXT_REQUIRED" });
  const head = await command("git", ["rev-parse", "HEAD"], "source-identity");
  if (head.kind === "error") return head;
  if (head.value.trim() !== sha) return err({ code: "RELEASE_SOURCE_SHA_MISMATCH" });
  const host = hostAdapter(config);
  const origins = configuredOrigins(process.env.STAGING_BACKEND_ORIGIN, process.env.STAGING_WALLET_RPC_ORIGIN);
  if (operation === "preflight") {
    if (candidate || previous || !imageDigest(image)) return err({ code: "INVALID_PREFLIGHT_ARGUMENTS" });
    if (origins.kind === "error") return origins;
    return await preflight(host, origins.value, sha, image, transaction, path.resolve(filename));
  }
  if (!candidate || !previous || !["release", "populate", "recover"].includes(operation ?? "")) return err({ code: "INVALID_RELEASE_ARGUMENTS" });
  let raw: unknown;
  try { raw = JSON.parse(await readFile(filename, "utf8")); }
  catch { return err({ code: "STAGING_HANDOFF_UNREADABLE" }); }
  const parsed = parseHandoff(raw);
  if (parsed.kind === "error") return parsed;
  const plan = parsed.value;
  if (plan.sourceSha !== sha || plan.transaction !== transaction || (image !== undefined && image !== plan.image)) return err({ code: "STAGING_HANDOFF_CONTEXT_MISMATCH" });
  const allowlist = candidateAllowlist(plan.before, candidate, previous);
  if (allowlist.kind === "error") return allowlist;
  // Recovery only restores what the handoff recorded, so it must not depend on release configuration.
  if (operation === "recover") return await recover(host, plan, candidate, previous);
  if (origins.kind === "error") return origins;
  if (origins.value.backend !== plan.before.origins.backend || origins.value.wallet !== plan.before.origins.wallet)
    return err({ code: "STAGING_HANDOFF_CONTEXT_MISMATCH" });
  if (operation === "populate") return await appendBatch(host, plan);
  const result = await coordinateRelease(async step => {
    console.log(JSON.stringify({ check: "staging-release", operation: step, status: "running", sourceSha: sha }));
    switch (step) {
      case "prepare": return await prepare(host, plan, candidate, previous);
      case "apply": return await apply(host, plan, candidate, previous);
      case "activate": return await frontend("activate", plan, candidate, previous);
      case "finalize": return await finalize(host, plan, candidate);
      case "verify": return await frontend("verify", plan, candidate, previous);
      case "commit": return await commit(host, plan);
      case "frontend-rollback": {
        // A lost SSH response after durable commit is not a failed deployment.
        const state = await phase(host, plan);
        return state.kind === "error" ? state : state.value === "committed" ? ok(undefined) : await frontend("rollback", plan, candidate, previous);
      }
      case "host-rollback": return await rollbackHost(host, plan);
    }
  });
  if (result.kind === "error") return result;
  console.log(JSON.stringify({ check: "staging-release", status: "committed", sourceSha: sha, image: plan.image,
    preservedAnvilImage: plan.before.containers.anvil.imageId, generation: plan.before.runtime.generation, frontend: APP_ORIGIN, deploymentId: candidate }));
  return result;
}

// Adapters allow CI to exercise real command generation and recovery without a host.
export { apply as applyApplication, rollbackHost as restoreApplications, recover as recoverRelease, populate as populateBatch, appendBatch, changedFiles };

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.on("SIGINT", cancelOperations);
  process.on("SIGTERM", cancelOperations);
  try {
    const result = await main();
    if (result.kind === "error") {
      console.error(JSON.stringify(result.error));
      const hint = refusalHint(result.error);
      if (hint.kind === "some") console.error("::error::" + hint.value);
      process.exitCode = 1;
    }
  } catch { console.error(JSON.stringify({ code: cancellation.signal.aborted ? "RELEASE_CANCELLED" : "STAGING_RELEASE_UNEXPECTED_FAILURE" })); process.exitCode = 1; }
  finally { process.removeListener("SIGINT", cancelOperations); process.removeListener("SIGTERM", cancelOperations); }
}
