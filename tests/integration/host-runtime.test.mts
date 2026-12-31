/** The boot and shutdown coordinator against a simulated machine: real command generation, no Docker or host. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { err, ok } from "../../packages/catalog-contracts/src/result.js";
import { boot, shutdown } from "../../scripts/deploy/host-runtime.mjs";
import { SHUTDOWN_RECORD, shutdownRecord } from "../../scripts/deploy/host-runtime-policy.mjs";
import { ACTIVE, installHostRuntime, type Host } from "../../scripts/deploy/staging-host.mjs";
import { HOST_ROOT, VOLUMES, volume, type Container } from "../../scripts/deploy/staging-policy.mjs";
import { RELEASE, appConfiguration, fixture, inspected, issuedRelease, observations, settingsAnswers } from "../ci/staging-fixture.mjs";

type Override = (body: string) => ReturnType<Host> | undefined;
type Service = "anvil" | "backend" | "frontend" | "reader" | "ponder" | "postgres" | "caddy";
const SYSTEM = "7421839472983749283";
const failure = (code: string): Override => () => Promise.resolve(err({ code }));

/** Holds what survives a reboot (files and stopped containers) and answers the coordinator's programs from it. */
function machine(t: test.TestContext) {
  const { before } = fixture();
  const { anvil, backend, frontend, reader, ponder, postgres, ingress } = before.containers;
  const files = new Map<string, string>();
  const services = new Map<Service, Container>([["anvil", anvil], ["backend", backend], ["frontend", frontend], ["reader", reader], ["ponder", ponder], ["postgres", postgres], ["caddy", ingress]]
    .map(([name, container]) => [name as Service, { ...(container as Container) }]));
  const log: string[] = [];
  const overrides: Partial<Record<string, Override>> = {};
  const facts = { generation: before.indexGeneration, head: before.head, checkpoint: before.head.hash, chain: "c".repeat(64), volumes: "2026-12-30T00:00:00Z",
    balance: 10_000_000, system: SYSTEM, exit: "false 0 false", status: 401, app: appConfiguration, credential: "" };
  const recreated = { anvil: "1", reader: "3", ponder: "4", backend: "2", frontend: "6", caddy: "5" } as const;
  const recreate = (body: string) => {
    for (const [, name] of body.matchAll(/ up -d [^\n]* (anvil|reader|ponder|backend|frontend|caddy)\n/g)) {
      const service = name as keyof typeof recreated, source = { anvil, backend, frontend, reader, ponder, caddy: ingress }[service];
      const directory = /-f '([^']+)\/deploy\/compose\.yaml'/.exec(body)?.[1] ?? "";
      services.set(service, { ...source, id: recreated[service].repeat(64), running: true, startedAt: "2026-12-31T00:00:00Z",
        configFiles: ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "release.override.json"].map(file => `${directory}/deploy/${file}`),
        networkMode: service === "reader" || service === "ponder" ? "container:" + services.get("anvil")?.id : source.networkMode });
    }
  };
  const state = () => JSON.stringify({ chainId: "0x7a69", head: facts.head, pinHash: before.runtime.pin.blockHash, checkpointHash: facts.checkpoint,
    factoryCodeSha256: "6".repeat(64), factoryCodeSize: 100, accounts: Array.from({ length: 20 }, (_, index) => ({ address: "0x" + (index + 1).toString(16).padStart(40, "0"),
      eth: "0xde0b6b3a7640000", usdc: "0x" + facts.balance.toString(16).padStart(64, "0") })) });
  const status = () => observations({ ...before, head: facts.head, indexGeneration: facts.generation });
  const host: Host = async (body, operation, input) => {
    log.push(operation);
    const syntax = spawnSync("bash", ["-n"], { input: "set -euo pipefail\n" + body, encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, `Invalid shell syntax in ${operation}: ${syntax.stderr}`);
    assert.doesNotMatch(body, /\bmigrate\b|db-bootstrap|docker pull|--batch| bootstrap\b| down\b|volume (?:rm|create)/, operation);
    const owner = /^test "\$\(cat '[^']+deployment\.active'\)" = '([^']+)'$/m.exec(body)?.[1];
    if (owner !== undefined) assert.equal(files.get(ACTIVE), owner, `${operation} must own the lease`);
    const custom = overrides[operation]?.(body);
    if (custom) return await custom;
    switch (operation) {
      case "take-runtime-lease": {
        if (files.has(ACTIVE)) return ok("held\n");
        files.set(ACTIVE, /printf '%s\\n' '([^']+)'/.exec(body)?.[1] ?? "");
        return ok("taken\n");
      }
      case "release-runtime-lease": files.delete(ACTIVE); return ok("");
      case "clear-shutdown-record": files.delete(SHUTDOWN_RECORD); return ok("");
      case "write-shutdown-record": files.set(SHUTDOWN_RECORD, input ?? ""); return ok("");
      case "shutdown-record-present": return ok(files.has(SHUTDOWN_RECORD) ? "present\n" : "missing\n");
      case "shutdown-record": return ok(files.get(SHUTDOWN_RECORD) ?? "");
      case "consume-shutdown-record": files.delete(SHUTDOWN_RECORD); return ok("");
      case "inspect-containers": return ok([...services.values()].map(inspected).join("\n"));
      case "host-installation": return ok([before.current, "a".repeat(64), "b".repeat(64), facts.chain, ...VOLUMES.map(name => `${name} ${facts.volumes}`)].join("\n") + "\n");
      case "private-api": return ok(facts.status + "\n");
      case "deployment-runtime": return ok(JSON.stringify(status().runtime));
      case "deployment-health": return ok(JSON.stringify(status().health));
      case "chain-proof": return ok(JSON.stringify(status().chain));
      case "anvil-state": return ok(state());
      case "database-system": return ok(facts.system + "\n");
      case "start-database": services.set("postgres", { ...postgres, running: true, startedAt: "2026-12-31T00:00:00Z" }); return ok("");
      case "start-anvil":
        for (const [, id] of body.matchAll(/docker rm '([a-f0-9]{64})'/g)) for (const [name, item] of services) if (item.id === id) services.delete(name);
        facts.generation = /generation='(g[a-f0-9]+)'/.exec(body)?.[1] ?? "";
        recreate(body);
        return ok("");
      case "start-applications": facts.credential = issuedRelease(body) ?? ""; recreate(body); return ok("");
      case "start-ingress": recreate(body); return ok("");
      case "restore-volatile-directories": case "renew-credential": return ok("");
      case "local-ingress": return ok(JSON.stringify({ chain: { result: "0x7a69" }, block: { result: facts.head }, app: facts.app }));
      default: {
        const setting = settingsAnswers(RELEASE)[operation];
        if (setting !== undefined) return ok(setting);
        const stopped = /^stop-(.+)$/.exec(operation)?.[1] as Service | undefined, container = stopped && services.get(stopped);
        if (!stopped || !container) return err({ code: "UNEXPECTED_TEST_OPERATION", operation });
        services.set(stopped, { ...container, running: false });
        return ok(facts.exit + "\n");
      }
    }
  };
  t.mock.method(console, "log", () => {});
  const running = () => [...services].filter(([, container]) => container.running).map(([name]) => name).sort();
  const operations = () => log.splice(0);
  return { host, files, services, facts, overrides, running, operations };
}
const LIFECYCLE = /^(?:stop-|start-|consume|restore-volatile|write-)/;

test("a clean shutdown closes ingress first, captures the quiet fork, stops the database last and records it", async t => {
  const target = machine(t);
  assert.deepEqual(await shutdown(target.host), ok(undefined));
  const operations = target.operations();
  assert.deepEqual(operations.filter(name => LIFECYCLE.test(name)),
    ["stop-caddy", "stop-frontend", "stop-backend", "stop-ponder", "stop-reader", "stop-anvil", "stop-postgres", "write-shutdown-record"]);
  const quiet = operations.lastIndexOf("anvil-state");
  assert.ok(operations.indexOf("stop-reader") < quiet && quiet < operations.indexOf("stop-anvil"));
  assert.ok(operations.indexOf("host-installation") > operations.indexOf("stop-postgres"), "the flushed files are digested, not the live ones");
  assert.deepEqual(target.running(), []);
  assert.equal(target.files.has(ACTIVE), false);
  const saved = shutdownRecord(JSON.parse(target.files.get(SHUTDOWN_RECORD) ?? "null"));
  assert.equal(saved.kind, "ok");
  if (saved.kind === "ok") assert.deepEqual([saved.value.databaseSystem, saved.value.state.head, saved.value.indexGeneration], [SYSTEM, fixture().before.head, "g1"]);
});

test("a reboot consumes the record, resumes the same fork in a new generation and opens Caddy last", async t => {
  const target = machine(t);
  assert.equal((await shutdown(target.host)).kind, "ok");
  target.operations();
  assert.deepEqual(await boot(target.host), ok("resumed"));
  const operations = target.operations();
  assert.deepEqual(operations.filter(name => LIFECYCLE.test(name)),
    ["consume-shutdown-record", "restore-volatile-directories", "start-database", "start-anvil", "start-applications", "start-ingress"]);
  assert.ok(operations.indexOf("anvil-state") < operations.indexOf("start-applications"));
  assert.ok(operations.indexOf("chain-proof") < operations.indexOf("start-ingress"));
  assert.ok(operations.indexOf("local-ingress") > operations.indexOf("start-ingress"));
  assert.match(target.facts.generation, /^g[a-f0-9]{16}$/);
  // The volatile credential did not survive the reboot; the same release receives a new one.
  assert.equal(target.facts.credential, RELEASE);
  assert.deepEqual([target.files.has(SHUTDOWN_RECORD), target.files.has(ACTIVE)], [false, false]);
  assert.equal(target.running().length, 7);
  // The record was single-use: a crash after this boot has nothing to resume from.
  for (const [name, container] of target.services) target.services.set(name, { ...container, running: false });
  assert.deepEqual(await boot(target.host), err({ code: "SHUTDOWN_RECORD_MISSING" }));
  assert.deepEqual(target.running(), ["postgres"]);
});

for (const [name, change, code] of [
  ["a container started after the shutdown", target => { const item = target.services.get("anvil"); if (item) target.services.set("anvil", { ...item, startedAt: "2026-12-31T01:00:00Z" }); }, "SHUTDOWN_CONTAINERS_CHANGED"],
  ["a changed chain file", target => { target.facts.chain = "d".repeat(64); }, "SHUTDOWN_CHECKPOINT_CHANGED"],
  ["a recreated volume", target => { target.facts.volumes = "2026-12-31T02:00:00Z"; }, "SHUTDOWN_VOLUMES_CHANGED"],
  ["a damaged record", target => { target.files.set(SHUTDOWN_RECORD, "{}"); }, "SHUTDOWN_RECORD_INVALID"],
  ["a missing record", target => { target.files.delete(SHUTDOWN_RECORD); }, "SHUTDOWN_RECORD_MISSING"],
] as ReadonlyArray<[string, (target: ReturnType<typeof machine>) => void, string]>) {
  test(`${name} leaves the fork stopped and traffic closed`, async t => {
    const target = machine(t);
    assert.equal((await shutdown(target.host)).kind, "ok");
    target.operations();
    change(target);
    assert.deepEqual(await boot(target.host), err({ code }));
    // The private database alone comes up, because operator recovery needs it.
    assert.deepEqual(target.operations().filter(item => LIFECYCLE.test(item)), ["start-database"]);
    assert.deepEqual(target.running(), ["postgres"]);
    assert.equal(target.files.has(ACTIVE), false);
  });
}

for (const [name, prepare, code] of [
  ["a rewound fork", target => { target.facts.checkpoint = "0x" + "9".repeat(64); }, "FORK_CHECKPOINT_NOT_CANONICAL"],
  ["changed test balances", target => { target.facts.balance = 6_000_000; }, "FUNDED_ACCOUNTS_CHANGED"],
  ["another database cluster", target => { target.facts.system = "1111111111111111111"; }, "DATABASE_IDENTITY_CHANGED"],
  ["a failed index", target => { target.overrides["start-applications"] = failure("INDEX_FAILED"); }, "INDEX_FAILED"],
  ["an API that skips authentication", target => { target.facts.status = 200; }, "SERVICE_API_AUTH_REQUIRED"],
  ["an application for another wallet origin", target => { target.facts.app = { ...appConfiguration, localWalletRpc: "https://rpc.other.example.com" }; },
    "STAGING_APP_CONFIGURATION_MISMATCH"],
] as ReadonlyArray<[string, (target: ReturnType<typeof machine>) => void, string]>) {
  test(`${name} during boot closes everything but the database and cannot be retried`, async t => {
    const target = machine(t);
    assert.equal((await shutdown(target.host)).kind, "ok");
    prepare(target);
    assert.deepEqual(await boot(target.host), err({ code }));
    assert.deepEqual(target.running(), ["postgres"]);
    assert.deepEqual([target.files.has(SHUTDOWN_RECORD), target.files.has(ACTIVE)], [false, false]);
  });
}

test("an active or interrupted deployment lease stops both operations untouched", async t => {
  const target = machine(t);
  target.files.set(ACTIVE, "12345-1");
  for (const operation of [shutdown, boot]) assert.deepEqual(await operation(target.host), err({ code: "DEPLOYMENT_LEASE_HELD" }));
  assert.deepEqual(target.operations(), ["take-runtime-lease", "take-runtime-lease"]);
  assert.equal(target.files.get(ACTIVE), "12345-1");
  assert.equal(target.running().length, 7);
});

for (const [name, prepare, code] of [
  ["an unhealthy application", target => { const item = target.services.get("backend"); if (item) target.services.set("backend", { ...item, health: "unhealthy" }); }, "STAGING_CONTAINERS_UNHEALTHY"],
  ["a killed Anvil", target => { target.facts.exit = "false 137 true"; }, "ANVIL_STOP_NOT_GRACEFUL"],
  ["a failed record write", target => { target.overrides["write-shutdown-record"] = failure("DISK_FULL"); }, "DISK_FULL"],
] as ReadonlyArray<[string, (target: ReturnType<typeof machine>) => void, string]>) {
  test(`${name} still stops every service in order, without a resumable record`, async t => {
    const target = machine(t);
    target.files.set(SHUTDOWN_RECORD, "stale");
    prepare(target);
    assert.deepEqual(await shutdown(target.host), err({ code }));
    assert.deepEqual(target.running(), []);
    assert.deepEqual([target.files.has(SHUTDOWN_RECORD), target.files.has(ACTIVE)], [false, false]);
  });
}

test("starting the unit beside a serving runtime only takes over its shutdown", async t => {
  const target = machine(t);
  assert.deepEqual(await boot(target.host), ok("already-serving"));
  assert.deepEqual(target.operations().filter(name => LIFECYCLE.test(name)), []);
});

test("the installation digest and record programs work on a real file system", async t => {
  const target = machine(t), root = mkdtempSync(join(tmpdir(), "host-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bodies = new Map<string, string>();
  const capture: Host = (body, operation, input, timeout) => { bodies.set(operation, body); return target.host(body, operation, input, timeout); };
  assert.equal((await shutdown(capture)).kind, "ok");
  const release = join(root, "releases", RELEASE), chain = join(root, "volumes", volume("chain"));
  for (const directory of [join(release, "deploy"), join(root, "env/stage"), join(root, "bin"), join(root, "state"), join(chain, "chain")]) mkdirSync(directory, { recursive: true });
  symlinkSync(release, join(root, "current"));
  for (const file of ["compose.yaml", "compose.stage.yaml", "compose.ingress.yaml", "Caddyfile", "release.override.json"]) writeFileSync(join(release, "deploy", file), file);
  for (const file of ["bin/anvil", "env/stage/compose.env", "env/stage/backend.env"]) writeFileSync(join(root, file), file);
  for (const file of ["chain/state.json", "chain/mnemonic", "fork.json"]) writeFileSync(join(chain, file), file);
  const run = (operation: string, input = "") => spawnSync("bash", ["-c", `set -euo pipefail
    docker() { case "$4" in *Mountpoint*) echo "${root}/volumes/$5";; *CreatedAt*) shift 4; for name; do echo "$name 2026"; done;; esac; }
    ${(bodies.get(operation) ?? "exit 9").replaceAll(HOST_ROOT, root)}`], { encoding: "utf8", input, timeout: 10_000, env: { PATH: process.env.PATH } });
  // A missing deployment manifest is never treated as a new fork.
  assert.notEqual(run("host-installation").status, 0);
  writeFileSync(join(chain, "indexed.json"), "{}");
  const digests = () => { const result = run("host-installation"); assert.equal(result.status, 0, result.stderr); return result.stdout.trim().split("\n"); };
  const first = digests();
  assert.equal(first[0], release);
  assert.equal(first.length, 4 + VOLUMES.length);
  writeFileSync(join(root, "env/stage/backend.env"), "edited");
  const settings = digests();
  assert.deepEqual(first.map((line, index) => line === settings[index]), first.map((_, index) => index !== 2));
  writeFileSync(join(chain, "chain/state.json"), "advanced");
  assert.notEqual(digests()[3], first[3]);
  const owner = /= '(host-shutdown-[^']+)'/.exec(bodies.get("write-shutdown-record") ?? "")?.[1] ?? "";
  writeFileSync(join(root, "deployment.active"), owner + "\n");
  assert.equal(run("write-shutdown-record", "{}\n").status, 0);
  assert.equal(readFileSync(join(root, "state/clean-shutdown.json"), "utf8"), "{}\n");
  assert.equal(existsSync(join(root, "state/clean-shutdown.json.next")), false);
});

test("a release installs the bundled coordinator from its image and runs it through the release symlink", async t => {
  const root = mkdtempSync(join(tmpdir(), "host-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ["image", "bin", "release"]) mkdirSync(join(root, directory));
  symlinkSync(join(root, "release"), join(root, "current"));
  await build({ entryPoints: ["scripts/deploy/host-runtime-main.mts"], bundle: true, platform: "node", target: "node22", format: "esm",
    outfile: join(root, "image/host-runtime.mjs"), logLevel: "silent" });
  assert.match(readFileSync("docker/Dockerfile", "utf8"), /host-runtime-main\.mts --bundle [^\n]*--format=esm --outfile=backend\/dist\/host-runtime\.mjs/);
  // A small launcher stands in for the image's Node, so the test copies no large binary.
  writeFileSync(join(root, "image/node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
  const install = () => spawnSync("bash", ["-c", `set -euo pipefail
    docker() { case "$1" in create) echo box;; rm) test "$2" = box; echo removed >> "${root}/removed";;
      cp) shift; test "$1" != -L || shift; cp "${root}/image/$(basename "\${1#box:}")" "$2";; *) exit 9;; esac; }
    ${installHostRuntime(join(HOST_ROOT, "release"), "sha256:" + "a".repeat(64)).replaceAll(HOST_ROOT, root)}`], { encoding: "utf8", timeout: 20_000 });
  const installed = install();
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(readFileSync(join(root, "removed"), "utf8"), "removed\n");
  const result = spawnSync(join(root, "current/host/node"), [join(root, "current/host/runtime.mjs"), "unknown"], { encoding: "utf8", env: {} });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr), { code: "INVALID_RUNTIME_OPERATION" });
  assert.notEqual(install().status, 0, "an installed release is never overwritten");
});
