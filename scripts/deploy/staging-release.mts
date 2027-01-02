#!/usr/bin/env node
/** Runner-side staging coordinator. Host commands only pull/run containers and
 * inspect the persistent runtime; they never build, test or initialize a fork. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { APPLICATIONS, COMPOSE_PROJECT, HOST_ROOT, VOLUMES,
  composeOverride, configuredOrigins, coordinateRelease, imageDigest, imageId,
  parseHandoff, preservedRuntime, refusalHint, releaseId, releasePath, revision,
  shellQuote as q, transactionId, verifyTopology,
  type DeployError, type Handoff, type Snapshot, type StagingOrigins } from "./staging-policy.mjs";
import { ACTIVE, ROOT_ENV, announceBootUnit, armBootUnit, bindings, cancelOperations, cancellation, command, compose, containers, credentialRelease, deployComposeFiles,
  hostAdapter, installHostRuntime, issueCredential, lock, proof, publicIngress, pullReleaseImage, uploadSources, writeRemote, type Host } from "./staging-host.mjs";
import { POPULATE_TIMEOUT_SECONDS, historyBounded, historyBoundedBody, parsePopulateOutput, populateBody, populateEvidence, stopBatchJob,
  type BatchOutcome } from "./staging-populate.mjs";

export type { Host } from "./staging-host.mjs";

const ownerGuard = (plan: Handoff) => `test "$(cat ${q(ACTIVE)})" = ${q(plan.transaction)}\n`;
const releaseDirectory = (plan: Handoff) => `${HOST_ROOT}/releases/${plan.sourceSha}-${plan.transaction}`;
const sourceFiles = (plan: Handoff) => deployComposeFiles(releaseDirectory(plan));
const deployedCompose = (plan: Handoff) => compose([releaseDirectory(plan) + "/candidate.compose.json"], plan.image);

async function snapshot(host: Host, expected: StagingOrigins, checkpoint?: string): Promise<Result<{ snapshot: Snapshot; checkpointHash: string }, DeployError>> {
  const inspected = await containers(host);
  if (inspected.kind === "error") return inspected;
  const topology = verifyTopology(inspected.value);
  if (topology.kind === "error") return topology;
  const config = await bindings(host, expected);
  if (config.kind === "error") return config;
  const credential = await credentialRelease(host);
  if (credential.kind === "error") return credential;
  const current = await host(`test -L ${q(HOST_ROOT + "/current")}\nreadlink -e ${q(HOST_ROOT + "/current")}\nsha256sum ${q(HOST_ROOT + "/bin/anvil")}`, "host-release-identity");
  if (current.kind === "error") return current;
  const lines = current.value.trim().split("\n");
  const binarySha256 = lines[1]?.split(/\s+/)[0];
  if (lines.length !== 2 || !releasePath(lines[0]) || !binarySha256 || !/^[a-f0-9]{64}$/.test(binarySha256)) return err({ code: "HOST_RELEASE_IDENTITY_INVALID" });
  const runtime = await proof(host, topology.value.anvil.id, checkpoint);
  if (runtime.kind === "error") return runtime;
  return ok({ snapshot: { current: lines[0], containers: topology.value, binarySha256, origins: config.value, credentialRelease: credential.value,
    runtime: runtime.value.runtime, indexGeneration: runtime.value.indexGeneration, head: runtime.value.head }, checkpointHash: runtime.value.checkpointHash });
}

async function preflight(host: Host, origins: StagingOrigins, sha: string, image: string, transaction: string, output: string): Promise<Result<void, DeployError>> {
  const idle = await host(`test ! -e ${q(ACTIVE)}\ndocker volume inspect ${VOLUMES.map(q).join(" ")} >/dev/null\n` +
    `test -f ${q(ROOT_ENV + "/compose.env")}\ntest -x ${q(HOST_ROOT + "/bin/anvil")}`, "host-preflight");
  if (idle.kind === "error") return idle;
  const current = await snapshot(host, origins);
  if (current.kind === "error") return current;
  const accessible = await publicIngress(host, current.value.snapshot.origins, current.value.snapshot.head);
  if (accessible.kind === "error") return accessible;
  const handoff: Handoff = { version: 1, sourceSha: sha, image, transaction, project: COMPOSE_PROJECT, before: current.value.snapshot };
  const parsed = parseHandoff(handoff);
  if (parsed.kind === "error") return parsed;
  try {
    await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
    await writeFile(output, JSON.stringify(parsed.value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    console.log(JSON.stringify({ check: "staging-preflight", status: "passed", sourceSha: sha, generation: handoff.before.runtime.generation,
      preservedAnvilImage: handoff.before.containers.anvil.imageId, appOrigin: handoff.before.origins.app, walletOrigin: handoff.before.origins.wallet }));
    return ok(undefined);
  } catch { return err({ code: "HANDOFF_WRITE_FAILED" }); }
}

function preservedGuard(plan: Handoff): string {
  return [plan.before.containers.anvil, plan.before.containers.ingress, plan.before.containers.postgres].map(container =>
    `test "$(docker inspect --format '{{.Id}} {{.Image}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Running}}' ${q(container.id)})" = ` +
    q(`${container.id} ${container.imageId} ${container.startedAt} ${container.restarts} true`)).join("\n") + "\n";
}

async function prepare(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const current = await snapshot(host, plan.before.origins, plan.before.head.number);
  if (current.kind === "error") return current;
  const unchanged = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
  if (unchanged.kind === "error") return unchanged;
  if (current.value.snapshot.current !== plan.before.current ||
    APPLICATIONS.some(service => current.value.snapshot.containers[service].id !== plan.before.containers[service].id) ||
    current.value.snapshot.credentialRelease !== plan.before.credentialRelease) return err({ code: "STAGING_CHANGED_AFTER_PREFLIGHT" });
  const directory = releaseDirectory(plan);
  const begin = await host(lock(`test ! -e ${q(ACTIVE)}\n${preservedGuard(plan)}` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}\n` +
    `mkdir -m 700 ${q(directory)}\nmkdir -m 700 ${q(directory + "/deploy")}\n` +
    `printf '%s\\n' preparing > ${q(directory + "/phase")}\n` +
    `printf '%s\\n' ${q(plan.transaction)} > ${q(ACTIVE)}\n` +
    `if test -e ${q(HOST_ROOT + "/previous")}; then test -L ${q(HOST_ROOT + "/previous")}; readlink -e ${q(HOST_ROOT + "/previous")} > ${q(directory + "/previous-pointer")}; else : > ${q(directory + "/previous-pointer")}; fi\n` +
    `ln -s ${q(HOST_ROOT + "/env")} ${q(directory + "/deploy/env")}`), "begin-release");
  if (begin.kind === "error") return begin;
  // Caddy keeps running from the file it was started with; a changed Caddyfile or
  // ingress image takes effect only through the manual runtime restart.
  const uploaded = await uploadSources(host, directory);
  if (uploaded.kind === "error") return uploaded;
  const override = composeOverride(plan.before, plan.image, releaseId(directory));
  const priorOverride = composeOverride(plan.before, plan.before.containers.backend.imageId, releaseId(plan.before.current));
  for (const [filename, contents] of [
    ["deploy/release.override.json", JSON.stringify(override)],
    ["previous.override.json", JSON.stringify(priorOverride)],
    ["handoff.json", JSON.stringify(plan)],
  ]) {
    const written = await writeRemote(host, directory + "/" + filename, contents + "\n", "write-release-ledger");
    if (written.kind === "error") return written;
  }
  const previousFiles = [...plan.before.containers.backend.configFiles, directory + "/previous.override.json"];
  const saved = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `${compose(previousFiles, plan.before.containers.backend.imageRef)} --profile jobs config --format json > ${q(directory + "/previous.compose.json")}\n` +
    `chmod 600 ${q(directory + "/previous.compose.json")}\n` +
    `${compose(sourceFiles(plan), plan.image)} config --quiet`), "snapshot-compose");
  if (saved.kind === "error") return saved;
  const pulled = await pullReleaseImage(host, ownerGuard(plan), directory, plan.image, plan.sourceSha);
  if (pulled.kind === "error") return pulled;
  const installed = await host(lock(ownerGuard(plan) + installHostRuntime(directory, plan.image) +
    `printf '%s\\n' prepared > ${q(directory + "/phase")}`), "install-host-runtime", undefined, 120_000);
  return installed.kind === "error" ? installed : ok(undefined);
}

/** The current generation is retained. Only compatible migrations and view updates belong in an ordinary release.
 * The API and the application stop and start together, so both always hold the credential of the same release. */
function startApplications(composeCommand: string, release: string): string {
  return `${composeCommand} --profile jobs run --rm --no-deps -T migrate\n` +
    // Reader queries must not acquire shared locks while views are replaced.
    `timeout --signal=TERM --kill-after=15s 330 ${composeCommand} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 ponder\n` +
    `${composeCommand} --profile jobs run --rm --no-deps -T publish\n` +
    `timeout --signal=TERM --kill-after=15s 120 ${composeCommand} up -d --no-deps --no-build --pull never --force-recreate reader\n` + issueCredential(release) +
    `timeout --signal=TERM --kill-after=15s 330 ${composeCommand} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 backend\n` +
    `timeout --signal=TERM --kill-after=15s 330 ${composeCommand} up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 300 frontend\n`;
}
const APPLICATION_TIMEOUT_MS = 1_200_000;

async function apply(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = prepared\n` +
    `printf '%s\\n' applying > ${q(directory + "/phase")}\n` +
    `${compose([directory + "/previous.compose.json"], plan.before.containers.backend.imageId)} stop --timeout 90 frontend backend reader ponder\n` +
    `${compose(sourceFiles(plan), plan.image)} --profile jobs config --format json > ${q(directory + "/candidate.compose.json")}\n` +
    startApplications(deployedCompose(plan), releaseId(directory)) +
    `printf '%s\\n' applied > ${q(directory + "/phase")}`), "apply-application-containers", undefined, APPLICATION_TIMEOUT_MS);
  return result.kind === "error" ? result : ok(undefined);
}

/** The complete serving contract with the new image, then both public origins. Nothing is committed before this passes. */
async function verify(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const candidateImage = await host(`cat ${q(releaseDirectory(plan) + "/candidate.image-id")}`, "candidate-image-identity");
  if (candidateImage.kind === "error") return candidateImage;
  const expectedImage = candidateImage.value.trim();
  if (!imageId(expectedImage)) return err({ code: "CANDIDATE_IMAGE_ID_INVALID" });
  let last: DeployError = { code: "RELEASE_NOT_READY" };
  const deadline = Date.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 18 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const current = await snapshot(host, plan.before.origins, plan.before.head.number);
    if (current.kind === "ok") {
      const preserved = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
      if (preserved.kind === "error") return preserved;
      const running = current.value.snapshot;
      if (APPLICATIONS.some(service => running.containers[service].imageId !== expectedImage))
        return err({ code: "CANDIDATE_CONTAINER_IMAGE_MISMATCH" });
      if (running.credentialRelease !== releaseId(releaseDirectory(plan))) return err({ code: "CANDIDATE_CREDENTIAL_MISMATCH" });
      const ingress = await publicIngress(host, running.origins, running.head);
      if (ingress.kind === "ok") return ingress;
      last = ingress.error;
    } else last = current.error;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

/** The public application from outside the host, on desktop and mobile. A failure still rolls the release back. */
async function smoke(plan: Handoff): Promise<Result<void, DeployError>> {
  // Loaded here because no other operation needs a browser.
  const { smokeStaging } = await import("../ci/staging-smoke.mjs");
  const result = await smokeStaging(plan.before.origins.app);
  if (result.kind === "ok") return result;
  console.error(JSON.stringify({ check: "staging-smoke", ...result.error }));
  return err({ code: result.error.code, operation: result.error.stage });
}

async function commit(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const directory = releaseDirectory(plan);
  const result = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `test "$(cat ${q(directory + "/phase")})" = applied\n` +
    `test "$(readlink -e ${q(HOST_ROOT + "/current")})" = ${q(plan.before.current)}\n` +
    `printf '%s\\n' ${q(plan.image)} > ${q(directory + "/image")}\n` +
    `ln -s ${q(plan.before.current)} ${q(HOST_ROOT + "/previous.next-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/previous.next-" + plan.transaction)} ${q(HOST_ROOT + "/previous")}\n` +
    `ln -s ${q(directory)} ${q(HOST_ROOT + "/current.next-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/current.next-" + plan.transaction)} ${q(HOST_ROOT + "/current")}\n` +
    `printf '%s\\n' committed > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "commit-release");
  if (result.kind === "error") return result;
  // The release is durable. A unit that cannot take over is announced and never fails this step.
  announceBootUnit("staging-release", await armBootUnit(host));
  return ok(undefined);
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

/** Every deployed commit appends one batch; its journal makes a retry resume or verify it. An error fails this
 * step alone, while the committed release stays deployed. */
async function appendBatch(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const history = await host(historyBoundedBody(plan.before.containers.anvil.id), "anvil-history-limit");
  const safe = history.kind === "error" ? history : historyBounded(history.value);
  if (safe.kind === "error") {
    console.log(JSON.stringify({ check: "staging-populate", status: "blocked", sourceSha: plan.sourceSha, code: safe.error.code }));
    console.log(`::error title=Demo batch blocked::Staging is deployed at ${plan.sourceSha}, but its demo batch cannot run safely: ${safe.error.code}. ` +
      "Anvil must run with a history limit. Run the workflow Restart staging Anvil with reason version, then rerun this step.");
    return err({ code: "DEMO_BATCH_BLOCKED", operation: safe.error.code });
  }
  // The first measured save above 3 GiB already exceeded the reader deadline.
  // Warn the operator, without restarting Anvil or skipping the release batch.
  const { snapshotBytes } = safe.value;
  if (snapshotBytes !== undefined && snapshotBytes >= 3 * 1024 ** 3)
    console.log("::warning title=Large Anvil snapshot::Scheduled saves can stall RPC. Schedule Restart staging Anvil with reason compact between batches.");
  console.log(JSON.stringify({ check: "staging-populate", status: "running", sourceSha: plan.sourceSha, snapshotBytes }));
  let batch: Result<BatchOutcome, DeployError>;
  try { batch = await populate(host, plan); } catch { batch = err({ code: "POPULATE_EXCEPTION" }); }
  const evidence = populateEvidence(plan.sourceSha, batch);
  console.log(JSON.stringify(evidence));
  if (evidence.status === "complete") return ok(undefined);
  // A release keeps the running Anvil, whose wallet listener can predate the gate that pauses visitors.
  const hint = evidence.code === "BATCH_WALLET_GATE_UNAVAILABLE"
    ? " This run wrote nothing, because it could not pause public wallet submissions. If Anvil was started by an earlier release, " +
      "run the workflow Restart staging Anvil with reason version. Then rerun this step."
    : evidence.code === "APP_BLOCK_UNAVAILABLE"
      ? " The app could not verify the block. Preserve the journal and recheck the index and fork before resuming."
    : evidence.code === "APP_FORK_MISMATCH"
      ? " Block hashes conflict. Stop writes and verify the canonical checkpoint before any retry." : "";
  console.log(`::error title=Demo batch failed::Staging is deployed at ${plan.sourceSha}. Only its demo batch failed: ${evidence.code} (phase ${evidence.phase}).${hint}`);
  return err({ code: "DEMO_BATCH_FAILED", operation: evidence.code });
}

async function phase(host: Host, plan: Handoff): Promise<Result<string, DeployError>> {
  const result = await host(`if test -f ${q(releaseDirectory(plan) + "/phase")}; then cat ${q(releaseDirectory(plan) + "/phase")}; else printf '%s\\n' absent; fi`, "release-phase");
  if (result.kind === "error") return result;
  const value = result.value.trim();
  return ["absent", "preparing", "prepared", "applying", "applied", "committed", "rolling-back", "rolled-back"].includes(value)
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
  for (const service of APPLICATIONS) {
    const current = inspected.value.filter(container => container.service === service);
    if (current.length > 1 || current.some(container => ![candidateImage, plan.before.containers[service].imageId].includes(container.imageId) ||
      container.networkMode !== plan.before.containers[service].networkMode)) return err({ code: "ROLLBACK_CONTAINER_OWNERSHIP_CHANGED" });
  }
  const previousCompose = compose([directory + "/previous.compose.json"], plan.before.containers.backend.imageId);
  const restored = await host(lock(ownerGuard(plan) + preservedGuard(plan) +
    `current=$(readlink -e ${q(HOST_ROOT + "/current")})\n` +
    `test "$current" = ${q(plan.before.current)} || test "$current" = ${q(directory)}\n` +
    `rm -rf -- ${q(directory + "/registry")}\n` +
    `printf '%s\\n' rolling-back > ${q(directory + "/phase")}\n` +
    `${previousCompose} stop --timeout 90 frontend backend reader ponder\n` + startApplications(previousCompose, releaseId(plan.before.current)) +
    `current=$(readlink -e ${q(HOST_ROOT + "/current")})\n` +
    `test "$current" = ${q(plan.before.current)} || test "$current" = ${q(directory)}\n` +
    `ln -s ${q(plan.before.current)} ${q(HOST_ROOT + "/current.rollback-" + plan.transaction)}\n` +
    `mv -Tf ${q(HOST_ROOT + "/current.rollback-" + plan.transaction)} ${q(HOST_ROOT + "/current")}\n` +
    `prior=$(cat ${q(directory + "/previous-pointer")})\n` +
    `if test -n "$prior"; then case "$prior" in /opt/base-stock/releases/*) ;; *) exit 1;; esac; ` +
    `ln -s "$prior" ${q(HOST_ROOT + "/previous.rollback-" + plan.transaction)}; mv -Tf ${q(HOST_ROOT + "/previous.rollback-" + plan.transaction)} ${q(HOST_ROOT + "/previous")}; ` +
    `elif test "$(readlink ${q(HOST_ROOT + "/previous")} 2>/dev/null || true)" = ${q(plan.before.current)}; then rm ${q(HOST_ROOT + "/previous")}; fi`), "restore-previous-containers", undefined, APPLICATION_TIMEOUT_MS);
  if (restored.kind === "error") return restored;
  let last: DeployError = { code: "ROLLBACK_RUNTIME_NOT_READY" };
  const deadline = Date.now() + 5 * 60_000;
  for (let attempt = 0; attempt < 18 && Date.now() < deadline; attempt++) {
    if (cancellation.signal.aborted) return err({ code: "RELEASE_CANCELLED" });
    const current = await snapshot(host, plan.before.origins, plan.before.head.number);
    if (current.kind === "ok") {
      const preserved = preservedRuntime(plan.before, current.value.snapshot, current.value.checkpointHash);
      if (preserved.kind === "error") return preserved;
      if (APPLICATIONS.some(service => current.value.snapshot.containers[service].imageId !== plan.before.containers[service].imageId) ||
        current.value.snapshot.credentialRelease !== plan.before.credentialRelease) return err({ code: "ROLLBACK_IMAGE_OR_CREDENTIAL_MISMATCH" });
      const ingress = await publicIngress(host, current.value.snapshot.origins, plan.before.head);
      if (ingress.kind === "error") return ingress;
      const done = await host(lock(ownerGuard(plan) + `printf '%s\\n' rolled-back > ${q(directory + "/phase")}\nrm -f ${q(ACTIVE)}`), "record-rollback");
      return done.kind === "error" ? done : ok(undefined);
    }
    last = current.error;
    await delay(5000, undefined, { signal: cancellation.signal });
  }
  return err(last);
}

/** After an interrupted run: completes the rollback, or releases the lease of a finished release. Safe to repeat. */
async function recover(host: Host, plan: Handoff): Promise<Result<void, DeployError>> {
  const current = await phase(host, plan);
  if (current.kind === "error") return current;
  if (current.value === "absent") return ok(undefined);
  if (current.value === "committed" || current.value === "rolled-back") {
    // A committed release may still own the lease of its interrupted demo batch.
    const cleaned = await host(lock(`if test -e ${q(ACTIVE)}; then ${ownerGuard(plan)}${stopBatchJob(plan.sourceSha)}rm -f ${q(ACTIVE)}; fi\n` +
      `rm -rf -- ${q(releaseDirectory(plan) + "/registry")}`), "retire-completed-lease");
    return cleaned.kind === "error" ? cleaned : ok(undefined);
  }
  return await rollbackHost(host, plan);
}

async function main(): Promise<Result<void, DeployError>> {
  const [operation, filename, ...extra] = process.argv.slice(2);
  const sha = process.env.GITHUB_SHA, image = process.env.RELEASE_IMAGE;
  const transaction = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  const temporary = process.env.RUNNER_TEMP, config = process.env.FUSION_SSH_CONFIG;
  if (extra.length || !filename || !temporary || !config || !path.resolve(config).startsWith(path.resolve(temporary) + path.sep) ||
    !path.resolve(filename).startsWith(path.resolve(temporary) + path.sep) ||
    !revision(sha) || !transactionId(transaction) || process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_EVENT_NAME !== "push" || process.env.GITHUB_REF !== "refs/heads/master" ||
    process.env.GITHUB_REPOSITORY !== "investifi/base-stock-maxxing") return err({ code: "MASTER_RELEASE_CONTEXT_REQUIRED" });
  const head = await command("git", ["rev-parse", "HEAD"], "source-identity");
  if (head.kind === "error") return head;
  if (head.value.trim() !== sha) return err({ code: "RELEASE_SOURCE_SHA_MISMATCH" });
  const host = hostAdapter(config);
  const origins = configuredOrigins(process.env.STAGING_APP_ORIGIN, process.env.STAGING_WALLET_RPC_ORIGIN);
  if (operation === "preflight") {
    if (!imageDigest(image)) return err({ code: "INVALID_PREFLIGHT_ARGUMENTS" });
    if (origins.kind === "error") return origins;
    return await preflight(host, origins.value, sha, image, transaction, path.resolve(filename));
  }
  if (!["release", "populate", "recover"].includes(operation ?? "")) return err({ code: "INVALID_RELEASE_ARGUMENTS" });
  let raw: unknown;
  try { raw = JSON.parse(await readFile(filename, "utf8")); }
  catch { return err({ code: "STAGING_HANDOFF_UNREADABLE" }); }
  const parsed = parseHandoff(raw);
  if (parsed.kind === "error") return parsed;
  const plan = parsed.value;
  if (plan.sourceSha !== sha || plan.transaction !== transaction || (image !== undefined && image !== plan.image)) return err({ code: "STAGING_HANDOFF_CONTEXT_MISMATCH" });
  // Recovery only restores what the handoff recorded, so it must not depend on release configuration.
  if (operation === "recover") return await recover(host, plan);
  if (origins.kind === "error") return origins;
  if (origins.value.app !== plan.before.origins.app || origins.value.wallet !== plan.before.origins.wallet)
    return err({ code: "STAGING_HANDOFF_CONTEXT_MISMATCH" });
  if (operation === "populate") return await appendBatch(host, plan);
  const result = await coordinateRelease(async step => {
    console.log(JSON.stringify({ check: "staging-release", operation: step, status: "running", sourceSha: sha }));
    switch (step) {
      case "prepare": return await prepare(host, plan);
      case "apply": return await apply(host, plan);
      case "verify": return await verify(host, plan);
      case "smoke": return await smoke(plan);
      case "commit": return await commit(host, plan);
      case "host-rollback": return await rollbackHost(host, plan);
    }
  });
  if (result.kind === "error") return result;
  console.log(JSON.stringify({ check: "staging-release", status: "committed", sourceSha: sha, image: plan.image,
    preservedAnvilImage: plan.before.containers.anvil.imageId, generation: plan.before.runtime.generation, app: plan.before.origins.app }));
  return result;
}

// Adapters allow CI to exercise real command generation and recovery without a host.
export { apply as applyApplication, verify as verifyRelease, commit as commitRelease, rollbackHost as restoreApplications, recover as recoverRelease, populate as populateBatch, appendBatch,
  snapshot as servingSnapshot };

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
