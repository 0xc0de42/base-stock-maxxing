import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { anvilHash } from "../../scripts/demo/base-anvil.cts";
import { parseUpstream } from "../../scripts/deploy/staging-anvil-env.mjs";
import { deployComposeFiles, type Host } from "../../scripts/deploy/staging-host.mjs";
import { STAGING_PIN, TEMPLATES, roleSettings, seedIdentity, seedInputs, type Templates } from "../../scripts/deploy/staging-initialize-policy.mjs";
import { installStaging, populateStaging, stopPopulation, type InstallRequest } from "../../scripts/deploy/staging-initialize.mjs";
import { COMPOSE_PROJECT, HOST_ROOT, VOLUMES, type Container } from "../../scripts/deploy/staging-policy.mjs";
import { ORIGINS, appConfiguration, fixture, inspected, issuedRelease, observations, settingsAnswers } from "../ci/staging-fixture.mjs";

/** Synthetic secrets with a shared marker, so one search finds any leak. */
const MARK = "initSentinel";
const PASSWORDS = { admin: "a1".repeat(32), ponder: "b2".repeat(32), fusion: "c3".repeat(32), migrator: "d4".repeat(32), reader: "e5".repeat(32) };
const SECRETS = [MARK, "registrySentinel", ...Object.values(PASSWORDS)];
const SHA = "4".repeat(40), TRANSACTION = "1700000000-1";
const DIRECTORY = `${HOST_ROOT}/releases/${SHA}-${TRANSACTION}`;

function request(): InstallRequest {
  const templates = Object.fromEntries(TEMPLATES.map(name => [name, readFileSync(`deploy/env/stage/${name}.env.example`, "utf8")])) as Templates;
  const upstream = parseUpstream(`https://base-mainnet.g.alchemy.com/v2/${MARK}Anvil0123456789`);
  const indexUpstream = parseUpstream(`https://base-mainnet.g.alchemy.com/v2/${MARK}Ponder0123456789`);
  const seed = seedInputs(SHA, templates.compose);
  if (upstream.kind === "error" || indexUpstream.kind === "error" || seed.kind === "error") throw new Error("fixture inputs");
  const settings = roleSettings({ templates, origins: ORIGINS, passwords: PASSWORDS, upstream: upstream.value, indexUpstream: indexUpstream.value });
  if (settings.kind === "error") throw new Error("fixture settings");
  return { sha: SHA, image: fixture().image, transaction: TRANSACTION, origins: ORIGINS, settings: settings.value, seed: seed.value };
}

type Overrides = Partial<Record<string, (body: string) => Awaited<ReturnType<Host>>>>;
const EMPTY = `setup=yes\nlease=no\nrelease=no\ncontainers=0\nvolumes=0\nsettings=0\nrecords=0\nbinary=${anvilHash}\n`;
const batch = JSON.stringify({ check: "demo-batch", status: "complete", sha: SHA, resumed: false, start: 10, end: 90,
  manifest: { status: "unavailable", code: "BATCH_RECEIPTS_UNAVAILABLE" } });

/** The real command renderer against a host that only remembers what it was told. */
function fakeHost(t: test.TestContext, overrides: Overrides = {}, installed = false) {
  const { before, image } = fixture(STAGING_PIN);
  const commands: Array<{ operation: string; body: string; input?: string }> = [], output: string[] = [];
  let phase = installed ? "committed" : "absent", credential = installed ? `${SHA}-${TRANSACTION}` : "";
  const running = (names: string[]): Container[] => Object.values(before.containers).filter(container => names.includes(container.service))
    .map(container => ({ ...container, configFiles: deployComposeFiles(DIRECTORY) }));
  let services = installed ? Object.values(before.containers).map(container => container.service) : [];
  const status = observations(before);
  const accounts = Array.from({ length: 20 }, (_, index) => ({ address: "0x" + (index + 1).toString(16).padStart(40, "0"),
    eth: "0xde0b6b3a7640000", usdc: "0x" + (10_000_000).toString(16).padStart(64, "0") }));
  const host: Host = async (body, operation, input) => {
    commands.push({ operation, body, input });
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}: ${syntax.stderr}`);
    const custom = overrides[operation]?.(body);
    if (custom?.kind === "error") return custom;
    for (const match of body.matchAll(/printf '%s\\n' ([a-z-]+) > '[^']*\/phase'/g)) phase = match[1] ?? phase;
    if (custom) return custom;
    const setting = settingsAnswers(credential)[operation];
    if (setting !== undefined) return ok(setting);
    switch (operation) {
      case "host-facts": return ok(EMPTY);
      case "pull-service-images": return ok(before.containers.backend.imageId + "\n");
      case "initialize-database": services = ["postgres"]; return ok("");
      case "start-fork": services = ["postgres", "anvil"]; return ok("");
      case "start-applications": services.push("reader", "ponder", "backend", "frontend"); credential = issuedRelease(body) ?? ""; return ok("");
      case "start-ingress": services.push("caddy"); return ok("");
      case "inspect-containers": return ok(running(services).map(inspected).join("\n"));
      case "deployment-runtime": return ok(JSON.stringify(status.runtime));
      case "deployment-health": return ok(JSON.stringify(status.health));
      case "chain-proof": return ok(JSON.stringify(status.chain));
      case "anvil-state": return ok(JSON.stringify({ chainId: "0x7a69", head: before.head, pinHash: STAGING_PIN.blockHash, checkpointHash: before.head.hash,
        factoryCodeSha256: "6".repeat(64), factoryCodeSize: 100, accounts }));
      case "application-configuration": return ok(JSON.stringify(appConfiguration));
      case "seed-evidence": return ok(JSON.stringify({ history: 96, block: 12, hash: "0x" + "7".repeat(64) }));
      case "host-release-identity": return ok(`${DIRECTORY}\n${anvilHash}  ${HOST_ROOT}/bin/anvil\n`);
      case "release-image": return ok(image + "\n");
      case "anvil-history-limit": return ok("bounded");
      case "populate-demo-batch": return ok(batch + "\n0\n");
      case "release-phase": return ok(phase + "\n");
      case "begin-installation": case "upload-compose": case "pull-validated-image": case "write-release-ledger": case "install-host-runtime":
      case "open-installation": case "write-role-settings": case "create-volumes": case "bootstrap-contracts": case "write-installation-record":
      case "arm-boot-unit": return ok("ready\n");
      case "commit-installation": case "retire-installation": case "mark-installation-failed":
      case "lease-demo-batch": case "release-demo-batch-lease": case "retire-completed-lease": return ok("");
      default: return err({ code: "UNEXPECTED_TEST_OPERATION", operation });
    }
  };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (target: string | URL | Request, init?: RequestInit) => {
    const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url;
    requests.push(url);
    if (url === ORIGINS.app + "/api/config") return Response.json(appConfiguration);
    const call: unknown = JSON.parse(String(init?.body));
    assert.ok(call && typeof call === "object" && "method" in call);
    return Response.json({ jsonrpc: "2.0", id: 1, result: call.method === "eth_chainId" ? "0x7a69" : before.head });
  });
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  const environment = { GHCR_TOKEN: process.env.GHCR_TOKEN, GITHUB_ACTOR: process.env.GITHUB_ACTOR };
  Object.assign(process.env, { GHCR_TOKEN: "registrySentinel", GITHUB_ACTOR: "operator" });
  t.after(() => { for (const [key, value] of Object.entries(environment)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const body = (operation: string) => commands.find(command => command.operation === operation)?.body ?? "";
  return { host, commands, output, requests, body, phase: () => phase, operations: () => commands.map(command => command.operation) };
}

test("a fresh installation builds the fork privately, verifies it, then opens Caddy and commits", async t => {
  const fake = fakeHost(t), install = request();
  assert.deepEqual(await installStaging(fake.host, install), ok(undefined));
  assert.equal(fake.phase(), "committed");
  const operations = fake.operations();
  const order = ["host-facts", "begin-installation", "pull-validated-image", "install-host-runtime", "open-installation", "create-volumes", "initialize-database",
    "start-fork", "bootstrap-contracts", "start-applications", "start-ingress", "write-installation-record", "commit-installation", "arm-boot-unit"];
  assert.deepEqual(operations.filter(operation => order.includes(operation)), order);

  const begin = fake.body("begin-installation");
  assert.ok(begin.indexOf("facts") < begin.indexOf("mkdir -m 700"), "emptiness is checked again under the lock");
  assert.deepEqual([...fake.body("create-volumes").matchAll(/docker volume create .*'([^']+)' >/g)].map(match => match[1]), VOLUMES);
  assert.match(fake.body("initialize-database"),
    /-T permissions\n[\s\S]*--wait-timeout 300 postgres\n[\s\S]*-T db-bootstrap\nrm -f '[^']*db-bootstrap\.env'\n[\s\S]*-T migrate/);
  const fork = fake.body("start-fork");
  assert.ok(fork.includes(`runtime.cts prepare-fork fresh ${seedIdentity(install.seed)} '${JSON.stringify(STAGING_PIN)}'`));
  assert.match(fork, /prepare-fork[^\n]*\n[^\n]*--force-recreate --wait --wait-timeout 600 anvil\n$/);
  assert.match(fake.body("start-applications"),
    /-T provision\n[\s\S]* reader\n[\s\S]* ponder\n[\s\S]*-T publish\n[\s\S]*openssl rand -hex 32[\s\S]* backend\n[\s\S]* frontend\n/);
  assert.match(fake.body("start-applications"), /--wait-timeout 1200 ponder\n/);
  assert.equal(issuedRelease(fake.body("start-applications")), `${SHA}-${TRANSACTION}`);
  // Every private check answers before the first public listener exists.
  for (const check of ["chain-proof", "anvil-state", "private-api", "application-configuration"])
    assert.ok(operations.includes(check) && operations.indexOf(check) < operations.indexOf("start-ingress"), check);
  assert.deepEqual(fake.requests, [], "an installation does not depend on public DNS");
  assert.match(fake.body("commit-installation"), new RegExp(`ln -s '${DIRECTORY}' '/opt/base-stock/current'[\\s\\S]*rm -f '/opt/base-stock/deployment\\.active'$`));
  for (const command of fake.commands) assert.doesNotMatch(command.body, / down\b|volume rm|--batch|docker build/, command.operation);

  const record: unknown = JSON.parse(fake.commands.find(command => command.operation === "write-installation-record")?.input ?? "null");
  assert.partialDeepStrictEqual(record, { sourceSha: SHA, image: install.image, seed: { pin: STAGING_PIN, history: 96, identity: seedIdentity(install.seed) },
    bootstrap: { history: 96 }, indexGeneration: "g1", imageIds: { application: "sha256:" + "f".repeat(64) } });
});

test("a boot unit that cannot take over leaves the installation committed and tells the operator what to do", async t => {
  for (const [answer, state] of [[ok("inactive\n"), "inactive"], [err({ code: "DEPLOY_COMMAND_FAILED" }), "unknown"]] as const) {
    const fake = fakeHost(t, { "arm-boot-unit": () => answer });
    assert.deepEqual(await installStaging(fake.host, request()), ok(undefined));
    assert.equal(fake.phase(), "committed");
    assert.equal(fake.operations().at(-1), "arm-boot-unit");
    const reported: unknown = JSON.parse(fake.output.find(line => line.includes('"boot-unit"')) ?? "null");
    assert.partialDeepStrictEqual(reported, { check: "staging-initialize", status: "action-required", state });
  }
});

test("secrets reach the host only on standard input, one role file at a time", async t => {
  const fake = fakeHost(t);
  assert.equal((await installStaging(fake.host, request())).kind, "ok");
  for (const secret of SECRETS) {
    for (const command of fake.commands) assert.ok(!command.body.includes(secret), command.operation);
    assert.ok(!fake.output.join("\n").includes(secret));
    for (const command of fake.commands.filter(item => item.input?.includes(secret)))
      assert.ok(["write-role-settings", "pull-validated-image"].includes(command.operation), command.operation);
  }
  const written = fake.commands.filter(command => command.operation === "write-role-settings");
  assert.equal(written.length, TEMPLATES.length);
  for (const command of written) assert.match(command.body, /^set -C\ncat > '\/opt\/base-stock\/env\/stage\/[a-z-]+\.env'\nchmod 600 /);
});

test("a host with an installation, or part of one, is refused before anything is written", async t => {
  for (const [facts, code] of [[EMPTY.replace("volumes=0", "volumes=8"), "PARTIAL_INSTALLATION_FOUND"], [EMPTY.replace("release=no", "release=yes"), "STAGING_ALREADY_INSTALLED"],
    [EMPTY.replace("lease=no", "lease=yes"), "DEPLOYMENT_ACTIVE"], ["setup=no\n", "HOST_SETUP_REQUIRED"]] as const) {
    const fake = fakeHost(t, { "host-facts": () => ok(facts) });
    const result = await installStaging(fake.host, request());
    assert.equal(result.kind === "error" && result.error.code, code);
    assert.deepEqual(fake.operations(), ["host-facts", "retire-installation"]);
    // Withdrawing touches a lease only when this attempt owns it.
    assert.match(fake.body("retire-installation"), new RegExp(`^[\\s\\S]*if test -f [^\\n]* && test "\\$\\(cat [^\\n]*\\)" = '${TRANSACTION}'; then\\n[\\s\\S]*fi$`));
  }
});

test("a failure before any state exists is withdrawn, so the installation can be started again", async t => {
  for (const operation of ["upload-compose", "pull-validated-image", "pull-service-images", "install-host-runtime"]) {
    const fake = fakeHost(t, { [operation]: () => err({ code: "DEPLOY_COMMAND_FAILED", operation }) });
    assert.deepEqual(await installStaging(fake.host, request()), err({ code: "DEPLOY_COMMAND_FAILED", operation }));
    assert.equal(fake.operations().at(-1), "retire-installation");
    assert.equal(fake.phase(), "retired");
    assert.ok(!fake.operations().includes("write-role-settings"));
  }
});

test("a failure after state exists closes public access and keeps the lease for the operator", async t => {
  for (const operation of ["write-role-settings", "create-volumes", "initialize-database", "start-fork", "bootstrap-contracts", "start-applications", "start-ingress",
    "write-installation-record", "commit-installation"]) {
    const fake = fakeHost(t, { [operation]: () => err({ code: "DEPLOY_COMMAND_FAILED", operation }) });
    assert.deepEqual(await installStaging(fake.host, request()), err({ code: "DEPLOY_COMMAND_FAILED", operation }));
    assert.equal(fake.operations().at(-1), "mark-installation-failed", operation);
    assert.equal(fake.phase(), "failed");
    const marked = fake.body("mark-installation-failed");
    assert.match(marked, / stop --timeout 30 caddy\n/);
    assert.doesNotMatch(marked, /rm |volume|down/);
    assert.match(fake.output.at(-1) ?? "", /reconciliation-required/);
  }
});

test("a fork at another block or an application without its configuration never opens to the public", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const other = observations(fixture().before);
  for (const [overrides, code] of [
    [{ "deployment-runtime": () => ok(JSON.stringify(other.runtime)), "deployment-health": () => ok(JSON.stringify(other.health)) }, "FORK_PIN_MISMATCH"],
    [{ "private-api": () => ok("200\n") }, "SERVICE_API_AUTH_REQUIRED"],
    [{ "application-configuration": () => ok(JSON.stringify({ ...appConfiguration, localWalletRpc: "https://other.example" })) }, "STAGING_APP_CONFIGURATION_MISMATCH"],
  ] as const) {
    const fake = fakeHost(t, overrides);
    const result = await installStaging(fake.host, request());
    assert.equal(result.kind === "error" && result.error.code, code);
    assert.ok(!fake.operations().includes("start-ingress"), code);
    assert.equal(fake.phase(), "failed");
  }
});

test("the first population waits for both public origins and then appends this release's batch", async t => {
  const fake = fakeHost(t, {}, true);
  assert.deepEqual(await populateStaging(fake.host, ORIGINS, SHA), ok(undefined));
  assert.deepEqual([...new Set(fake.requests)], [ORIGINS.wallet, ORIGINS.app + "/api/config"]);
  const operations = fake.operations();
  assert.deepEqual(operations.slice(-4), ["anvil-history-limit", "lease-demo-batch", "populate-demo-batch", "release-demo-batch-lease"]);
  const job = fake.body("populate-demo-batch");
  assert.ok(job.includes(`--batch '${SHA}'`) && job.includes(DIRECTORY + "/deploy/release.override.json") && job.includes(COMPOSE_PROJECT));

  const unreachable = fakeHost(t, {}, true);
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("DNS"); });
  assert.deepEqual(await populateStaging(unreachable.host, ORIGINS, SHA), err({ code: "PUBLIC_WALLET_RPC_UNAVAILABLE" }));
  assert.ok(!unreachable.operations().includes("lease-demo-batch"));
});

test("population and its recovery apply only to the serving release", async t => {
  const other = fakeHost(t, {}, true);
  assert.deepEqual(await populateStaging(other.host, ORIGINS, "7".repeat(40)), err({ code: "RELEASE_NOT_CURRENT" }));
  assert.deepEqual(await stopPopulation(other.host, ORIGINS, "7".repeat(40)), err({ code: "RELEASE_NOT_CURRENT" }));
  const fake = fakeHost(t, {}, true);
  assert.deepEqual(await stopPopulation(fake.host, ORIGINS, SHA), ok(undefined));
  const retire = fake.body("retire-completed-lease");
  assert.match(retire, new RegExp(`= '${TRANSACTION}'\\n[\\s\\S]*docker stop --time 90 'fusion-lightsail-batch-`));
});
