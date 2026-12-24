import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { loadGatewayEnv } from "../../backend/src/config/env.js";
import { splitFrontend } from "../../packages/fusion-read/src/splitConfig.js";
import { runtimeConfig } from "../../packages/fusion-read/src/runtimeConfig.js";
import { anvilSettings } from "../../scripts/demo/anvil-settings.cts";

for (const mode of ["dev", "stage"]) {
  const role = (name: string) =>
    parseEnv(readFileSync("deploy/env/" + mode + "/" + name + ".env.example", "utf8"));
  const web = role("frontend");
  const gateway = role("gateway");
  const backend = role("backend");
  const anvil = role("anvil");
  if (mode === "dev") {
    gateway.BACKEND_SERVICE_TOKEN = web.BACKEND_SERVICE_TOKEN = "test".repeat(10);
  } else {
    gateway.VERCEL_OWNER_ID = "team_test";
    gateway.STAGE_DEPLOYMENT_IDS = "dpl_a,dpl_b";
  }
  anvil.BASE_FORK_UPSTREAM_RPC_URL = "https://archive.invalid";

  test(mode + " role templates agree on origin and private RPC", () => {
    assert.equal(splitFrontend(web).kind, "ok");
    assert.equal(loadGatewayEnv(gateway).kind, "ok");
    assert.equal(runtimeConfig("backend", backend).kind, "ok");
    assert.equal(anvilSettings(anvil).kind, "ok");
    assert.equal(web.PUBLIC_APP_ORIGIN, backend.FUSION_IDENTITY_ORIGIN);
    assert.equal(web.PUBLIC_APP_ORIGIN, gateway.PUBLIC_APP_ORIGIN);
    assert.equal(anvil.RPC_URL, backend.RPC_URL);
    assert.equal(anvilSettings({ ...anvil, ANVIL_RETRIES: "0" }).kind, "ok");
  });

  test(mode + " rejects ambiguous roles, wrong origins and unsafe listeners", () => {
    for (const field of [
      "RPC_URL",
      "BASE_RPC_URL",
      "BASE_FORK_UPSTREAM_RPC_URL",
      "FUSION_DEPLOYMENT_FILE",
      "PINATA_JWT",
    ]) {
      const error = splitFrontend({ ...web, [field]: "sensitive" });
      assert.equal(error.kind, "error");
      assert.doesNotMatch(JSON.stringify(error), /sensitive/);
    }
    for (const patch of [
      { APP_ENV: "prod" },
      { EXPECTED_CHAIN_ID: "8453" },
      { BACKEND_URL: "http://localhost:3001" },
      { WALLET_RPC_URL: "http://127.0.0.1:8545" },
      { PUBLIC_APP_ORIGIN: "https://x.example/path" },
      { BACKEND_AUTH_MODE: mode === "dev" ? "oidc" : "token" },
    ]) {
      assert.equal(splitFrontend({ ...web, ...patch }).kind, "error");
    }
    assert.equal(
      loadGatewayEnv({ ...gateway, BACKEND_SERVICE_TOKEN: mode === "dev" ? "" : "x".repeat(40) }).kind,
      "error",
    );
    assert.equal(runtimeConfig("backend", { ...backend, CATALOG_HOST: "0.0.0.0" }).kind, "error");
    assert.equal(anvilSettings({ ...anvil, DEMO_ANVIL_HOST: "0.0.0.0" }).kind, "error");
    assert.equal(anvilSettings({ ...anvil, BASE_FORK_UPSTREAM_RPC_URL: "" }).kind, "error");
  });
}
