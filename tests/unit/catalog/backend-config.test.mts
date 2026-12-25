import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { rpcProvider } from "../../../backend/src/assets/fusion.ts";
import { readStockSupply } from "../../../backend/src/catalog/cstockSupply.ts";
import { baseRpc } from "../../../backend/src/catalog/indexer/rpc.ts";
import { loadBackendEnv } from "../../../backend/src/config/env.ts";
import { frontendConfig } from "../../../packages/fusion-read/src/runtimeConfig.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";

const { BASE_FORK_UPSTREAM_RPC_URL: _archive, ...host } = parseEnv(readFileSync(".env.example", "utf8"));
const stage = parseEnv(readFileSync("deploy/env/stage/backend.env.example", "utf8"));
const refused = (code: string, field: string) => ({ kind: "error", error: { code, field } });

test("the backend loader returns the settings that startup used to read from the raw environment", () => {
  const split = loadBackendEnv({ ...stage, FUSION_INDEX_DEPLOYMENT_FILE: "/demo/index.json", LOG_LEVEL: "warn", UNRELATED: "ignored" });
  assert(split.kind === "ok");
  assert.equal(split.value.APP_ENV, "stage");
  assert.equal(split.value.CLANKER_INDEX_FILE, "/var/lib/fusion/clanker.sqlite");
  assert.equal(split.value.FUSION_INDEX_DEPLOYMENT_FILE, "/demo/index.json");
  assert.equal(split.value.CATALOG_PORT, 3001);
  assert.equal(split.value.LOG_LEVEL, "warn");
  assert.equal("UNRELATED" in split.value, false);

  const plain = loadBackendEnv(host);
  assert(plain.kind === "ok");
  for (const field of ["APP_ENV", "CLANKER_INDEX_FILE", "FUSION_INDEX_DEPLOYMENT_FILE", "LOG_LEVEL"] as const) {
    assert.equal(plain.value[field], undefined, field);
  }
});

test("the fork client takes its endpoint, timeout and batch limits from the settings", (t) => {
  const provider = rpcProvider(
    backendSettings({ RPC_REQUEST_TIMEOUT_MS: 1234, RPC_BATCH_MAX_COUNT: 7, RPC_BATCH_STALL_MS: 0 }),
  );
  t.after(() => provider.destroy());
  const connection = provider._getConnection();
  assert.equal(connection.url, "http://127.0.0.1:8545");
  assert.equal(connection.timeout, 1234);
  assert.equal(provider._getOption("batchMaxCount"), 7);
  assert.equal(provider._getOption("batchStallTime"), 0);
});

test("launch index and stock supply requests take their endpoint and timeout from the settings", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout");
  const urls: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    urls.push(String(url));
    return new Response(null, { status: 503 });
  };
  const settings = backendSettings({ RPC_URL: "http://127.0.0.1:39463", RPC_REQUEST_TIMEOUT_MS: 1234 });
  assert.equal((await baseRpc(settings, basePin, fetcher).checkChain()).kind, "error");
  assert.equal((await readStockSupply(settings, fetcher, Date.now)).kind, "error");
  assert.deepEqual(urls, [settings.RPC_URL, settings.RPC_URL]);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[1234], [1234]]);
});

test("the backend loader keeps its stable codes and names the setting without its value", () => {
  assert.deepEqual(loadBackendEnv({}), refused("RPC_URL_MISSING", "RPC_URL"));
  assert.deepEqual(loadBackendEnv({ ...host, RPC_URL: "https://private.invalid" }), refused("RPC_URL_INVALID", "RPC_URL"));
  assert.deepEqual(loadBackendEnv({ ...host, BASE_RPC_URL: "private" }), refused("LEGACY_RPC_VARIABLE", "BASE_RPC_URL"));
  assert.deepEqual(loadBackendEnv({ ...host, CATALOG_PORT: "private" }), refused("INVALID_SETTING", "CATALOG_PORT"));
  assert.deepEqual(loadBackendEnv({ ...host, LOG_LEVEL: "verbose" }), refused("INVALID_SETTING", "LOG_LEVEL"));
  // The deployment reader takes a path, so an unset one has to be refused here.
  assert.deepEqual(
    loadBackendEnv({ ...host, FUSION_DEPLOYMENT_FILE: undefined }),
    refused("INVALID_SETTING", "FUSION_DEPLOYMENT_FILE"),
  );
  for (const input of [undefined, null, "RPC_URL=private"]) {
    assert.deepEqual(loadBackendEnv(input), refused("INVALID_SETTING", "ENVIRONMENT"));
  }
});

test("the backend loader checks a split deployment before the RPC endpoint", () => {
  const cases = [
    ["APP_ENV", { APP_ENV: "prod" }],
    ["APP_ENV", { APP_ENV: "" }],
    ["CATALOG_HOST", { CATALOG_HOST: "0.0.0.0" }],
    ["FUSION_IDENTITY_ORIGIN", { FUSION_IDENTITY_ORIGIN: "http://127.0.0.1:3000" }],
    ["FUSION_IDENTITY_ORIGIN", { APP_ENV: "dev" }],
    ["FUSION_IDENTITY_ORIGIN", { FUSION_IDENTITY_ORIGIN: undefined }],
  ] as const;
  for (const [field, patch] of cases) {
    assert.deepEqual(loadBackendEnv({ ...stage, RPC_URL: "", ...patch }), refused("INVALID_SETTING", field));
  }
  // Outside a split deployment the catalog may listen on every interface.
  assert.equal(loadBackendEnv({ ...host, CATALOG_HOST: "0.0.0.0" }).kind, "ok");
});

test("the backend loader reports every indexing conflict as CLANKER_INDEX_FILE", () => {
  for (const patch of [
    { CLANKER_INDEX_ENABLED: "1" },
    { CLANKER_INDEX_ENABLED: "1", CLANKER_INDEX_FILE: "relative.sqlite" },
    { CLANKER_INDEX_FILE: "/tmp/index" },
    { CLANKER_INDEX_FILE: "" },
    { FUSION_LOCAL_ROUTE_REGISTRATION: "1" },
  ]) {
    assert.deepEqual(loadBackendEnv({ ...host, ...patch }), refused("INVALID_SETTING", "CLANKER_INDEX_FILE"));
  }
});

test("the frontend settings are checked against the publishing secret but leave it out", () => {
  const config = frontendConfig({ ...host, METADATA_PUBLISHING: "1", PINATA_JWT: "private" });
  assert(config.kind === "ok");
  assert.doesNotMatch(JSON.stringify(config), /PINATA_JWT|private/);
  assert.deepEqual(frontendConfig({ ...host, PINATA_JWT: "private" }), refused("INVALID_SETTING", "PINATA_JWT"));
  assert.deepEqual(
    frontendConfig({ ...host, PUBLIC_APP_ORIGIN: "http://localhost:3100" }),
    refused("INVALID_SETTING", "PUBLIC_APP_ORIGIN"),
  );
});

test("the backend prints one config.invalid line and exits 1 before it listens", () => {
  const result = spawnSync(process.execPath, ["--import", "./scripts/register.mjs", "backend/src/main.ts"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, RPC_URL: "https://private.invalid" },
    timeout: 20_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const { time, ...line } = JSON.parse(result.stderr);
  assert.equal(new Date(time).toISOString(), time);
  assert.deepEqual(line, {
    level: "error",
    event: "config.invalid",
    code: "RPC_URL_INVALID",
    field: "RPC_URL",
  });
});
