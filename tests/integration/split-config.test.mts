import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { loadFusionHttpSettings } from "../../backend/src/config/fusion.js";
import { parseConsumerSettings } from "../../backend/src/indexing/settings.js";
import { splitFrontend, walletReadOrigin } from "../../packages/fusion-read/src/splitConfig.js";
import { anvilSettings } from "../../scripts/demo/anvil-settings.cts";
import { stageRelease } from "../helpers/service-credential.mts";

for (const mode of ["dev", "stage"]) {
  const role = (name: string) => parseEnv(readFileSync("deploy/env/" + mode + "/" + name + ".env.example", "utf8"));
  const web = role("frontend");
  const { DATABASE_URL, PONDER_SQL_URL, ...backend } = role("backend");
  const { CHAIN_SCOPE_ID, INDEX_GENERATION_ID } = role("compose");
  const anvil = role("anvil");
  if (mode === "dev") {
    backend.BACKEND_SERVICE_TOKEN = web.BACKEND_SERVICE_TOKEN = "test".repeat(10);
  } else {
    // The release's Compose override adds this; without it neither service starts.
    assert.equal(splitFrontend(web).kind, "error");
    assert.equal(loadFusionHttpSettings(backend).kind, "error");
    backend.FUSION_RELEASE = web.FUSION_RELEASE = stageRelease;
  }
  anvil.BASE_FORK_UPSTREAM_RPC_URL = "https://archive.invalid";

  test(mode + " role templates agree on origin and private RPC", () => {
    const frontend = splitFrontend(web);
    assert.equal(frontend.kind, "ok");
    assert.equal(walletReadOrigin(frontend.value), "http://anvil:8546");
    assert.equal(loadFusionHttpSettings(backend).kind, "ok");
    for (const settings of [web, backend])
      assert.equal(settings.SERVICE_CREDENTIAL_FILE, mode === "stage" ? "/run/fusion/stage/service/credential" : undefined);
    assert.equal(
      parseConsumerSettings({
        DATABASE_URL: DATABASE_URL?.replace(":@", ":test-only@"),
        CHAIN_SCOPE_ID,
        INDEX_GENERATION_ID,
        PONDER_SQL_URL,
      }).kind,
      "ok",
    );
    assert.equal(anvilSettings(anvil, "indexed-fork").kind, "ok");
    assert.equal(web.PUBLIC_APP_ORIGIN, backend.PUBLIC_APP_ORIGIN);
    assert.equal(anvil.RPC_URL, role("reader").CHAIN_READER_RPC_URL);
    assert.equal(anvil.RPC_URL, role("ponder").PONDER_LOCAL_RPC_URL);
    assert.equal(anvilSettings({ ...anvil, ANVIL_RETRIES: "0" }, "indexed-fork").kind, "ok");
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
      { BACKEND_URL: "https://api-stage.example.com" },
      { BACKEND_AUTH_MODE: mode === "dev" ? "release" : "token" },
      ...(mode === "stage" ? [{ FUSION_RELEASE: "latest" }, { SERVICE_CREDENTIAL_FILE: "credential" }] : []),
    ]) {
      assert.equal(splitFrontend({ ...web, ...patch }).kind, "error");
    }
    assert.equal(
      loadFusionHttpSettings({ ...backend, BACKEND_SERVICE_TOKEN: mode === "dev" ? "" : "x".repeat(40) }).kind,
      "error",
    );
    assert.equal(loadFusionHttpSettings({ ...backend, RPC_URL: anvil.RPC_URL }).kind, "error");
    assert.equal(anvilSettings({ ...anvil, DEMO_ANVIL_HOST: "0.0.0.0" }, "indexed-fork").kind, "error");
    assert.equal(anvilSettings({ ...anvil, BASE_FORK_UPSTREAM_RPC_URL: "" }, "indexed-fork").kind, "error");
  });
}
