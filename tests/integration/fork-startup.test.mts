import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadApplicationSettings } from "../../backend/src/indexing/config.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { splitFrontend } from "../../packages/fusion-read/src/splitConfig.js";
import { splitEnvironment } from "../helpers/frontend-settings.mts";

const hex = (n: number, length = 32) => "0x" + n.toString(16).padStart(length * 2, "0");
const runtime = publicRuntime(
  { chainId: 8453, blockNumber: 1, blockHash: hex(1) },
  {
    schemaVersion: 1,
    issuanceModel: "clanker-vault",
    executionVersion: 5,
    routePolicyVersion: 1,
    chainId: 31337,
    settlementToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    deploymentBlock: 2,
    contracts: { factory: hex(1, 20), executor: hex(2, 20), implementation: hex(3, 20) },
    preview: hex(4, 20),
  },
);
assert.equal(runtime.kind, "ok");
const backend = {
  APP_ENV: "demo",
  PUBLIC_APP_ORIGIN: "http://127.0.0.1:3000",
  BACKEND_AUTH_MODE: "token",
  BACKEND_SERVICE_TOKEN: "fixture-".repeat(5),
  FUSION_IDENTITY_DIRECTORY: "/tmp",
  CATALOG_HOST: "127.0.0.1",
  CATALOG_PORT: "39461",
  CATALOG_SHUTDOWN_TIMEOUT_MS: "1000",
  DATABASE_URL: "postgresql://fusion:fixture@127.0.0.1:1/test",
  CHAIN_SCOPE_ID: "demo",
  INDEX_GENERATION_ID: "generation1",
  PONDER_SQL_URL: "http://127.0.0.1:1/sql",
  EXPECTED_CHAIN_ID: "31337",
  FUSION_RUNTIME: JSON.stringify(runtime.value),
  FUSION_INSTANCE_ID: hex(1),
  FUSION_DEPLOYMENT_HASH: hex(2),
  FUSION_MANIFEST_HASH: hex(3),
};
const frontend = {
  ...splitEnvironment,
  APP_ENV: "demo",
  APP_HOST: "127.0.0.1",
  PORT: "39462",
  BACKEND_URL: "http://127.0.0.1:3001",
  PUBLIC_APP_ORIGIN: backend.PUBLIC_APP_ORIGIN,
  BACKEND_SERVICE_TOKEN: backend.BACKEND_SERVICE_TOKEN,
};

for (const [name, args, env, expected] of [
  ["direct API", ["backend/src/indexing/main.ts"], backend, "INVALID_SETTING"],
  ["frontend", ["scripts/frontend.cts", "start"], frontend, "INVALID_SPLIT_CONFIG"],
] as const) {
  test(name + " refuses a raw RPC endpoint before listening", () => {
    const child = spawnSync(process.execPath, ["--import", "./scripts/register.mjs", ...args], {
      env: { PATH: process.env.PATH, ...env, RPC_URL: "https://archive.invalid/private-path" },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(child.status, 1, child.stderr);
    assert.doesNotMatch(child.stdout, /listening|Ready/i);
    assert.match(child.stderr, new RegExp(expected));
    assert.doesNotMatch(child.stderr, /private-path|fixture-/);
  });
}

test("the direct API requires its complete binding and rejects competing node and storage inputs", async () => {
  const accepted = await loadApplicationSettings(backend);
  assert.equal(accepted.kind, "ok");
  for (const field of Object.keys(backend)) {
    for (const invalid of [undefined, "", " "]) {
      const input: Record<string, string> = { ...backend };
      if (invalid === undefined) delete input[field];
      else input[field] = invalid;
      assert.equal((await loadApplicationSettings(input)).kind, "error", field);
    }
  }
  for (const field of [
    "RPC_URL",
    "WALLET_RPC_URL",
    "BASE_FORK_UPSTREAM_RPC_URL",
    "FUSION_HISTORY_FILE",
    "CLANKER_INDEX_FILE",
    "CATALOG_INDEX_FROM_BLOCK",
  ]) {
    const rejected = await loadApplicationSettings({ ...backend, [field]: "private" });
    assert.deepEqual(rejected, { kind: "error", error: { code: "INVALID_SETTING", field } });
  }
  for (const patch of [
    { FUSION_INSTANCE_ID: hex(0) },
    { FUSION_DEPLOYMENT_HASH: hex(0) },
    { FUSION_MANIFEST_HASH: hex(0) },
    {
      FUSION_RUNTIME: JSON.stringify({
        ...accepted.value.expected.runtime,
        pin: { chainId: 8453, blockHash: hex(2), blockNumber: 1 },
      }),
    },
    { EXPECTED_CHAIN_ID: "8453" },
  ])
    assert.equal((await loadApplicationSettings({ ...backend, ...patch })).kind, "error");
});

test("demo startup binds the wallet listener and API separately and rejects direct node credentials", () => {
  assert.equal(splitFrontend(frontend).kind, "ok");
  for (const patch of [
    { WALLET_RPC_URL: "http://127.0.0.1:8545" },
    { WALLET_RPC_URL: "https://archive.invalid/secret" },
    { BACKEND_URL: splitEnvironment.WALLET_RPC_URL },
    { BACKEND_SERVICE_TOKEN: "" },
    { APP_HOST: "" },
    { PORT: "65536" },
    { RPC_MAX_IN_FLIGHT: "0" },
    { METADATA_PUBLISHING: "1" },
    { PINATA_JWT: "secret" },
  ])
    assert.equal(splitFrontend({ ...frontend, ...patch }).kind, "error");
  for (const field of [
    "RPC_URL",
    "BASE_RPC_URL",
    "LOCAL_BASE_RPC_URL",
    "CLANKER_BASE_RPC_URL",
    "CSTOCKS_BASE_RPC_URL",
    "BASE_FORK_UPSTREAM_RPC_URL",
  ]) {
    const result = splitFrontend({ ...frontend, [field]: "secret" });
    assert.deepEqual(result, { kind: "error", error: { code: "INVALID_SETTING", field } });
  }
});

test("rendered development services isolate the app from archive and direct node credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fusion-compose-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const templates = "deploy/env/dev";
  const target = join(dir, "env/dev");
  await mkdir(target, { recursive: true });
  for (const file of await readdir(templates)) {
    if (file.endsWith(".env.example"))
      await copyFile(join(templates, file), join(target, file.replace(/\.example$/, "")));
  }
  for (const file of ["compose.yaml", "compose.dev.yaml"]) await copyFile("deploy/" + file, join(dir, file));
  const result = spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      "env/dev/compose.env",
      "-f",
      "compose.yaml",
      "-f",
      "compose.dev.yaml",
      "config",
      "--format",
      "json",
    ],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, APP_ENV: "dev" }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const role = z.object({ environment: z.record(z.string(), z.unknown()) });
  const { services } = z
    .object({ services: z.object({ backend: role, frontend: role, anvil: role }) })
    .parse(JSON.parse(result.stdout));
  assert.equal(services.anvil.environment.RPC_URL, "http://127.0.0.1:8545");
  for (const { environment } of [services.backend, services.frontend]) {
    for (const key of ["RPC_URL", "BASE_FORK_UPSTREAM_RPC_URL", "CHAIN_READER_RPC_URL", "PONDER_LOCAL_RPC_URL"])
      assert.equal(key in environment, false, key);
  }
  assert.equal(services.frontend.environment.WALLET_RPC_URL, "http://127.0.0.1:8546");
  assert.equal(services.backend.environment.WALLET_RPC_URL, undefined);
});
