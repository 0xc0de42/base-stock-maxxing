import assert = require("node:assert/strict");
import test = require("node:test");
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { err, ok } from "@fusion/catalog-contracts";
import { splitFrontend } from "../../../packages/fusion-read/src/splitConfig";
import { anvilSettings } from "../../../scripts/demo/anvil-settings.cts";
import { presetSettings, projectCredentials, projectState } from "../../../scripts/demo/preset-settings.cts";
import { startPreset, type Compose } from "../../../scripts/demo/preset-start.cts";

const root = resolve(__dirname, "../../..");
const project = "fusion-demo-indexed-render";
const example = parseEnv(readFileSync(join(root, ".env.example"), "utf8"));
const secret = (n: number) => String(n).repeat(64);
const service = z.object({
  environment: z.record(z.string(), z.string().nullable()),
  command: z.array(z.string()).nullable().optional(),
  networks: z.record(z.string(), z.unknown()).optional(),
  network_mode: z.string().optional(),
  volumes: z.array(z.object({ source: z.string(), target: z.string(), read_only: z.boolean().optional() })).default([]),
  ports: z.array(z.object({ target: z.number(), published: z.string(), host_ip: z.string() })).default([]),
  healthcheck: z.object({ test: z.array(z.string()) }).optional(),
});
const configuration = z.object({
  services: z.record(z.string(), service),
  networks: z.record(z.string(), z.object({ internal: z.boolean().optional() })),
});

function render(index: "0" | "1" = "1") {
  const parsed = presetSettings({ ...example, CLANKER_INDEX_ENABLED: index, CLANKER_BACKFILL_HOURS: "3", APP_ENV: "stage", OTHER_SECRET: "private" });
  assert.equal(parsed.kind, "ok");
  const env = parsed.value;
  assert(!("APP_ENV" in env || "OTHER_SECRET" in env));
  const result = spawnSync("docker", ["compose", "--env-file", "/dev/null", "-p", project,
    "-f", "compose.yaml", "--profile", "jobs", "config", "--format", "json"], {
    cwd: root, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env,
      DEMO_POSTGRES_PASSWORD: secret(1), DEMO_MIGRATOR_PASSWORD: secret(2),
      DEMO_PONDER_PASSWORD: secret(3), DEMO_READER_PASSWORD: secret(4),
      DEMO_FUSION_PASSWORD: secret(5), DEMO_SERVICE_TOKEN: secret(6),
      CATALOG_INDEX_FROM_BLOCK: "66837943", RPC_URL: "https://wrong.invalid", CLANKER_INDEX_FILE: "old.sqlite",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /gateway:8080|\b8080\b|sqlite|CATALOG_INDEX_FROM_BLOCK|wrong\.invalid/i);
  return configuration.parse(JSON.parse(result.stdout));
}

test("root demo isolates the API, database, frontend, wallet and private queue", () => {
  const { services, networks } = render();
  const { anvil, backend, frontend } = services;
  assert.deepEqual(Object.keys(services).sort(), ["anvil", "backend", "bootstrap", "db-bootstrap", "frontend",
    "migrate", "permissions", "ponder", "populate", "postgres", "provision", "publish", "reader"]);
  assert.equal(backend.network_mode, undefined);
  assert.deepEqual(Object.keys(backend.networks ?? {}).sort(), ["api", "database", "sql"]);
  for (const network of ["api", "database", "sql"]) assert.equal(networks[network].internal, true);
  assert.deepEqual(Object.values(services).flatMap(item => item.ports), [
    { target: 8546, published: "8546", host_ip: "127.0.0.1" },
    { target: 3000, published: "3000", host_ip: "127.0.0.1" },
  ]);
  assert.equal(frontend.volumes.length, 0);
  assert.equal(splitFrontend(frontend.environment).kind, "ok");
  assert.equal(frontend.environment.BACKEND_URL, "http://backend:3001");
  assert.equal(frontend.environment.WALLET_RPC_URL, "http://127.0.0.1:8546");
  assert.equal(backend.environment.BACKEND_SERVICE_TOKEN, secret(6));
  assert.equal(frontend.environment.BACKEND_SERVICE_TOKEN, secret(6));
  assert.equal(backend.environment.PONDER_SQL_URL, "http://ponder:42069/sql");
  assert.deepEqual(backend.healthcheck?.test.slice(-2), ["health-backend", "--indexed-fork"]);
  assert.deepEqual(anvil.command?.slice(-2), ["anvil", "--indexed-fork"]);
  assert.equal(anvilSettings(z.record(z.string(), z.string()).parse(anvil.environment), "indexed-fork").kind, "ok");
  assert.deepEqual(backend.volumes.map(volume => volume.source).sort(), ["binding", "identity", "operations", "runtime"]);
  assert.equal(backend.volumes.find(volume => volume.source === "operations")?.read_only, true);
  assert.equal(anvil.volumes.find(volume => volume.source === "runtime")?.read_only, true);
  assert.doesNotMatch(JSON.stringify(backend.environment), /RPC|ANVIL|CLANKER|FUSION_DEPLOYMENT|DEMO_STATE/);
  for (const role of ["bootstrap", "populate", "provision", "ponder", "reader"])
    assert.equal(services[role].network_mode, "service:anvil");
  for (const role of ["bootstrap", "populate", "provision"])
    assert.equal(services[role].environment.FUSION_DEPLOYMENT_FILE, "/demo/indexed.json");
});

test("root demo separates role credentials and can run stock-only with no Ponder archive", () => {
  const { services } = render();
  function owners(value: string) {
    return Object.entries(services).filter(([, item]) => JSON.stringify(item.environment).includes(value))
      .map(([role]) => role).sort();
  }
  assert.deepEqual(owners("https://archive.invalid"), ["anvil"]);
  assert.deepEqual(owners("https://read-only-archive.invalid"), ["ponder"]);
  assert.deepEqual(owners("CLANKER_BACKFILL_HOURS"), ["anvil", "ponder"]);
  for (const role of ["anvil", "ponder"]) assert.equal(services[role].environment.CLANKER_BACKFILL_HOURS, "3");
  assert.deepEqual(owners(secret(1)), ["db-bootstrap", "postgres"]);
  assert.deepEqual(owners(secret(2)), ["db-bootstrap", "migrate", "publish"]);
  assert.deepEqual(owners(secret(3)), ["db-bootstrap", "ponder", "publish"]);
  assert.deepEqual(owners(secret(4)), ["db-bootstrap", "reader"]);
  assert.deepEqual(owners(secret(5)), ["backend", "db-bootstrap"]);
  assert.deepEqual(owners(secret(6)), ["backend", "frontend"]);
  const stockOnly = render("0").services;
  assert.equal(stockOnly.anvil.environment.CLANKER_BACKFILL_HOURS ?? null, null);
  const disabled = stockOnly.ponder.environment;
  assert.equal(disabled.CLANKER_INDEX_ENABLED, "0");
  assert.equal(disabled.PONDER_BASE_RPC_URL ?? null, null);
  assert.equal(disabled.CLANKER_BACKFILL_HOURS ?? null, null);
  assert.equal(presetSettings({ ...example, PONDER_BASE_RPC_URL: example.BASE_FORK_UPSTREAM_RPC_URL }).kind, "error");
});

test("an incomplete project cannot silently install a new database or replace saved credentials", t => {
  const dir = mkdtempSync(join(tmpdir(), "demo-credentials-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "demo.env");
  assert.equal(projectCredentials(file, false).kind, "error");
  const saved = projectCredentials(file, true);
  assert.equal(saved.kind, "ok");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(new Set(Object.values(saved.value)).size, 6);
  assert.deepEqual(projectCredentials(file, false), saved);
  chmodSync(file, 0o644);
  assert.equal(projectCredentials(file, true).kind, "error");

  const volumes = ["chain", "identity", "operations", "postgres_data"].map(key => project + "_" + key);
  assert.deepEqual(projectState(project, volumes, "resume"), ok("saved"));
  assert.deepEqual(projectState(project, [], "fresh"), ok("new"));
  assert.equal(projectState(project, [], "resume").kind, "error");
  for (const action of ["resume", "fresh", "local"]) {
    assert.equal(projectState(project, [project + "_demo-state"], action).kind, "error");
    for (const omitted of volumes)
      assert.equal(projectState(project, volumes.filter(name => name !== omitted), action).kind, "error");
  }
  assert.deepEqual(projectState(project, volumes.slice(0, 2), "import"), ok("import"));
  assert.equal(projectState(project, volumes, "import").kind, "error");
});

const pin = JSON.stringify({ chainId: 8453, blockNumber: 100, blockHash: "0x" + "ab".repeat(32) });
const startup = { profile: "1".repeat(64) + "." + "2".repeat(64), servingInterval: "300", populationInterval: "3600" };
function fixture(fail?: string) {
  const calls: Array<{ command: string; env: NodeJS.ProcessEnv }> = [];
  const compose: Compose = (args, _capture, env = {}) => {
    const command = args.join(" ");
    calls.push({ command, env });
    if (fail && command.includes(fail)) return err("FAILED");
    return ok(args.includes("select-fork") ? pin : "");
  };
  return { calls, compose };
}

test("fresh preset installs once, starts readers before the API, and rebinds after stock-only population", () => {
  const { calls, compose } = fixture();
  const result = startPreset(compose, { ...startup, state: "new",
    operation: { kind: "fresh", workflow: "curated", replay: undefined } });
  assert.equal(result.kind, "ok");
  const commands = calls.map(call => call.command);
  assert.equal(commands.filter(command => command.endsWith("db-bootstrap")).length, 1);
  assert(commands.some(command => command.endsWith("prepare-fork fresh " + startup.profile + " " + pin)));
  assert.deepEqual(commands.filter(command => command.includes("curated.cjs")).map(value => value.split(" ").at(-1)),
    ["init", "seed", "optional"]);
  const boots = calls.filter(call => call.command.startsWith("up ") && call.command.endsWith(" anvil"));
  assert.deepEqual(boots.map(boot => boot.env.ANVIL_STATE_INTERVAL_SECONDS), ["3600", "300"]);
  assert.notEqual(boots[0].env.INDEX_GENERATION_ID, boots[1].env.INDEX_GENERATION_ID);
  for (const boot of boots) {
    const cohort = calls.filter(call => call.env.INDEX_GENERATION_ID === boot.env.INDEX_GENERATION_ID);
    assert(cohort.every(call => call.env.DATABASE_SCHEMA === "ponder_" + boot.env.INDEX_GENERATION_ID));
    assert.deepEqual(cohort.map(call => call.command.split(" ").at(-1)),
      ["anvil", boot === boots[0] ? "bootstrap" : "--verify", "provision", "reader", "publish", "backend", "frontend"]);
    assert(cohort[3].command.endsWith("ponder reader"));
  }
});

test("recovery verifies existing contracts, stops on failed publication, and protects a running fork on pin mismatch", () => {
  for (const kind of ["resume", "restore", "import"] as const) {
    const { compose, calls } = fixture();
    const result = startPreset(compose, { ...startup, state: kind === "import" ? "import" : "saved",
      operation: { kind, checkpoint: "1234567890123" } });
    assert.equal(result.kind, "ok");
    assert(calls.some(call => call.command.endsWith("bootstrap.cjs --verify")));
    assert(!calls.some(call => call.command.endsWith(" bootstrap") || call.command.includes("select-fork")));
    if (kind !== "import") assert(!calls.some(call => call.command.includes("db-bootstrap")));
    if (kind !== "resume") assert(!calls.some(call => call.command.endsWith(" seed")));
  }
  const failed = fixture("publish");
  assert.equal(startPreset(failed.compose, { ...startup, state: "saved", operation: { kind: "resume" } }).kind, "error");
  assert(!failed.calls.some(call => call.command.startsWith("up ") && call.command.endsWith(" backend")));
  const mismatch = fixture();
  const replay = pin.replace("100", "101");
  assert.equal(startPreset(mismatch.compose, { ...startup, state: "saved",
    operation: { kind: "fresh", workflow: "smoke", replay } }).kind, "error");
  assert.equal(mismatch.calls.length, 1);
  assert.match(mismatch.calls[0].command, /select-fork/);
});
