import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readStockSupply } from "../../backend/src/catalog/cstockSupply.js";
import { backendSettings } from "../helpers/backend-settings.mts";

for (const args of [["backend/src/main.ts"], ["scripts/frontend.cts", "start"]]) {
  for (const [endpoint, expected] of [
    ["", "RPC_URL_MISSING"],
    ["https://archive.invalid/private-path", "RPC_URL_INVALID"],
  ] as const) {
    test(args[0] + " exits before listening with " + expected, () => {
      const child = spawnSync(process.execPath, ["--import", "./scripts/register.mjs", ...args], {
        env: {
          PATH: process.env.PATH,
          RPC_URL: endpoint,
          CATALOG_PORT: "39461",
          PORT: "39462",
          NEXT_TELEMETRY_DISABLED: "1",
        },
        encoding: "utf8",
        timeout: 4000,
      });
      assert.doesNotMatch(child.stdout, /listening|Ready/i);
      assert.equal(child.status, 1);
      assert.ok(child.stderr.includes(expected));
      assert.doesNotMatch(child.stderr, /private-path/);
    });
  }
}

test("supply reads use the local fork", async () => {
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    calls.push(String(url));
    return new Response(null, { status: 503 });
  };
  await readStockSupply(backendSettings({ RPC_URL: "http://127.0.0.1:39463" }), fetcher, Date.now);
  assert.deepEqual(calls, ["http://127.0.0.1:39463"]);
  // A remote endpoint is refused before any request, even when the loader is bypassed.
  const remote = await readStockSupply(backendSettings({ RPC_URL: "https://archive.invalid" }), fetcher, Date.now);
  assert.equal(remote.kind === "error" && remote.error.code, "SOURCE_UNAVAILABLE");
  assert.equal(calls.length, 1);
});

test("indexed compose keeps archive access out of both servers", () => {
  const files = [
    "compose.yaml",
    ...["vault", "base", "indexed", "preset"].map((n) => "docker/demo-" + n + ".compose.yaml"),
  ];
  const result = spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      ".env.example",
      ...files.flatMap((f) => ["-f", f]),
      "config",
      "--format",
      "json",
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        BASE_FORK_UPSTREAM_RPC_URL: "https://archive.invalid",
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  for (const service of ["backend", "frontend"]) {
    assert.doesNotMatch(JSON.stringify(config.services[service].environment), /archive.invalid/);
  }
});

import { parseEnv } from "node:util";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { frontendConfig } from "../../packages/fusion-read/src/runtimeConfig.js";
import { loadBackendEnv } from "../../backend/src/config/env.js";
import { preflight } from "../../backend/src/startup.js";

const { BASE_FORK_UPSTREAM_RPC_URL: archive, ...fixture } = parseEnv(readFileSync(".env.example", "utf8"));
const loaders = { backend: loadBackendEnv, frontend: frontendConfig };

for (const role of ["backend", "frontend"] as const) {
  test(role + " rejects missing fields, malformed values and competing endpoints", () => {
    const good = loaders[role](fixture);
    assert.equal(good.kind, "ok");
    for (const field of Object.keys(good.value)) {
      for (const invalid of [undefined, "", " "]) {
        assert.equal(loaders[role]({ ...fixture, [field]: invalid }).kind, "error", field);
      }
    }
    for (const RPC_URL of [
      "https://mainnet.base.org",
      "http://127.0.0.1",
      "http://user@127.0.0.1:8545",
      "http://127.0.0.1:8545/api",
      "http://127.0.0.1:8545?secret",
      "http://localhost:8545",
      "http://127.0.0.1:0",
    ])
      assert.equal(loaders[role]({ ...fixture, RPC_URL }).kind, "error");
    for (const key of [
      "BASE_RPC_URL",
      "LOCAL_BASE_RPC_URL",
      "CSTOCKS_BASE_RPC_URL",
      "CLANKER_BASE_RPC_URL",
      "BASE_FORK_UPSTREAM_RPC_URL",
    ])
      assert.equal(loaders[role]({ ...fixture, [key]: archive }).kind, "error");
  });
}

test("both roles verify the local chain, pin, deployment and instance before serving", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fork-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hash = "0x" + "ab".repeat(32),
    other = "0x" + "cd".repeat(32);
  const env = {
    ...fixture,
    FUSION_BASE_FORK_FILE: join(root, "pin.json"),
    FUSION_DEPLOYMENT_FILE: join(root, "manifest.json"),
    FUSION_IDENTITY_DIRECTORY: root,
    FUSION_HISTORY_FILE: join(root, "history.sqlite"),
    RPC_URL: "",
  };
  await writeFile(
    env.FUSION_BASE_FORK_FILE,
    JSON.stringify({ chainId: 8453, blockHash: hash, blockNumber: 1 }),
  );
  await writeFile(
    env.FUSION_DEPLOYMENT_FILE,
    JSON.stringify({
      schemaVersion: 1,
      issuanceModel: "deposit",
      executionVersion: 2,
      chainId: 31337,
      instance: hash,
      receipts: [{ blockNumber: 2, blockHash: hash }],
      deploymentBlock: 2,
      settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      contracts: {
        factory: "0x" + "1".repeat(40),
        implementation: "0x" + "2".repeat(40),
        executor: "0x" + "3".repeat(40),
      },
    }),
  );
  let fault = "";
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    if (fault === "timeout") return;
    if (fault === "redirect") {
      assert.equal(req.url, "/");
      res.writeHead(307, { location: "/forbidden" }).end();
      return;
    }
    const { method, id, params } = JSON.parse(data);
    const result =
      method === "eth_chainId"
        ? fault === "chain"
          ? "0x2105"
          : "0x7a69"
        : method === "anvil_nodeInfo"
          ? { forkConfig: { forkBlockNumber: 1 } }
          : method === "eth_getBlockByNumber"
            ? { number: params[0], hash: fault === params[0] ? other : hash }
            : method === "anvil_metadata"
              ? { instanceId: fault === "instance" ? other : hash }
              : fault === "code"
                ? "0x"
                : "0x6000";
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  env.RPC_URL = "http://127.0.0.1:" + address.port;
  for (const role of ["backend", "frontend"] as const) {
    fault = "";
    assert.equal((await preflight(role, env)).kind, "ok");
    for (fault of ["redirect", "timeout"]) {
      assert.deepEqual(await preflight(role, { ...env, RPC_REQUEST_TIMEOUT_MS: "100" }), {
        kind: "error",
        error: "RPC_UNREACHABLE",
      });
    }
    for (fault of ["chain", "0x1", "0x2", "code", "instance"])
      assert.deepEqual(await preflight(role, env), { kind: "error", error: "FORK_IDENTITY_MISMATCH" });
  }
  // This pin (block 1) predates every Clanker deployment, so any explicit index start is out of range.
  fault = "";
  for (const [start, code] of [["1", "INDEX_START_BELOW_DEPLOYMENTS"], ["66837943", "INDEX_START_ABOVE_PIN"]])
    assert.deepEqual(await preflight("backend", { ...env, CATALOG_INDEX_FROM_BLOCK: start }),
      { kind: "error", error: code + " CATALOG_INDEX_FROM_BLOCK" });
});

import { markets, stockFixture } from "../helpers/cstock-market.mjs";

test("historical fork supply preserves zero and omits failed subcalls", async () => {
  const stock = stockFixture();
  stock.options.ageSeconds = 86_400;
  stock.options.zeroSupply = 0;
  stock.options.missingSupply = 1;
  const result = await readStockSupply(backendSettings(), stock.fetcher, Date.now);
  assert.equal(result.kind, "ok");
  assert.equal(result.value.raw.get(markets.pools[0].address.toLowerCase()), "0");
  assert.equal(result.value.raw.has(markets.pools[1].address.toLowerCase()), false);
  stock.options.chain = 8453;
  assert.equal((await readStockSupply(backendSettings(), stock.fetcher, Date.now)).kind, "error");
});

test("the backend parses an optional integer CATALOG_INDEX_FROM_BLOCK", () => {
  const unset = loadBackendEnv(fixture);
  assert.equal(unset.kind === "ok" && unset.value.CATALOG_INDEX_FROM_BLOCK, undefined);
  const set = loadBackendEnv({ ...fixture, CATALOG_INDEX_FROM_BLOCK: "66837943" });
  assert.equal(set.kind === "ok" && set.value.CATALOG_INDEX_FROM_BLOCK, 66837943);
  for (const invalid of ["", " ", "-1", "1.5", "1e7", "0x3fbd8b7", "66837943 ", "9007199254740992"])
    assert.deepEqual(loadBackendEnv({ ...fixture, CATALOG_INDEX_FROM_BLOCK: invalid }),
      { kind: "error", error: { code: "INVALID_SETTING", field: "CATALOG_INDEX_FROM_BLOCK" } }, invalid);
});

test("enabled modes require their inputs and disabled modes reject conflicting settings", () => {
  for (const [role, overrides] of [
    ["frontend", { PUBLIC_APP_ORIGIN: "http://localhost:3100" }],
    ["frontend", { METADATA_PUBLISHING: "1" }],
    ["frontend", { PINATA_JWT: "disabled" }],
    ["frontend", { RPC_MAX_IN_FLIGHT: "0" }],
    ["frontend", { PORT: "65536" }],
    ["backend", { CLANKER_INDEX_ENABLED: "1" }],
    ["backend", { FUSION_LOCAL_ROUTE_REGISTRATION: "1" }],
    ["backend", { RPC_BATCH_STALL_MS: "-1" }],
  ] as const) {
    assert.equal(loaders[role]({ ...fixture, ...overrides }).kind, "error");
  }
  assert.equal(loadBackendEnv({ ...fixture, RPC_BATCH_STALL_MS: "0" }).kind, "ok");
  assert.equal(
    loadBackendEnv({ ...fixture, CLANKER_INDEX_ENABLED: "1", CLANKER_INDEX_FILE: "/tmp/index" })
      .kind,
    "ok",
  );
  assert.equal(
    frontendConfig({ ...fixture, METADATA_PUBLISHING: "1", PINATA_JWT: "test" }).kind,
    "ok",
  );
});

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DEPLOY_SOURCES } from "../../scripts/deploy/staging-host.mjs";
import { INGRESS_IMAGE } from "../../scripts/deploy/staging-policy.mjs";

test("staging ingress keeps archive access in Anvil and Caddy accepts its configuration", (t) => {
  const root = mkdtempSync(join(tmpdir(), "fork-ingress-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "env/stage"), { recursive: true });
  for (const file of DEPLOY_SOURCES) copyFileSync(join("deploy", file), join(root, file));
  for (const role of ["backend", "gateway"]) copyFileSync(`deploy/env/stage/${role}.env.example`, join(root, `env/stage/${role}.env`));
  writeFileSync(join(root, "env/stage/anvil.env"), readFileSync("deploy/env/stage/anvil.env.example", "utf8")
    .replace(/^BASE_FORK_UPSTREAM_RPC_URL=.*$/m, "BASE_FORK_UPSTREAM_RPC_URL=https://archive.invalid/private-path"));
  const composeEnv = parseEnv(readFileSync("deploy/env/stage/compose.env.example", "utf8"));
  writeFileSync(join(root, "compose.env"), readFileSync("deploy/env/stage/compose.env.example", "utf8").replace(/^SPLIT_IMAGE=.*$/m, "SPLIT_IMAGE=fusion-release:test"));
  const result = spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      join(root, "compose.env"),
      ...DEPLOY_SOURCES.filter((file) => file.endsWith(".yaml")).flatMap((file) => ["-f", join(root, file)]),
      "config",
      "--format",
      "json",
    ],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME, APP_ENV: "stage" }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.match(JSON.stringify(config.services.anvil.environment), /archive\.invalid/);
  for (const service of ["backend", "gateway", "caddy"]) {
    assert.doesNotMatch(JSON.stringify(config.services[service]), /archive\.invalid|private-path/, service);
    assert.equal(config.services[service].network_mode, "service:anvil", service);
  }
  // Syntax and adapter errors surface only in Caddy itself; run the pinned image offline.
  const caddy = spawnSync(
    "docker",
    [
      "run", "--rm", "--network", "none",
      "-e", "FUSION_API_HOST=" + composeEnv.STAGING_API_HOST,
      "-e", "FUSION_RPC_HOST=" + composeEnv.STAGING_RPC_HOST,
      "-v", join(root, "Caddyfile") + ":/etc/caddy/Caddyfile:ro",
      INGRESS_IMAGE,
      "caddy", "validate", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile",
    ],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(caddy.status, 0, caddy.stderr);
  assert.match(caddy.stdout + caddy.stderr, /Valid configuration/);
});
