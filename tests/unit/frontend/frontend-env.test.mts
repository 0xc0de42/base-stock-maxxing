import assert from "node:assert/strict";
import { test } from "node:test";
import { frontendEnv, loadFrontendEnv, metadataToken } from "../../../frontend/src/config/env.ts";
import { serviceFetch } from "../../../frontend/src/fusion/catalog/service.ts";
import { localEnvironment, localSettings, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";

const refused = (code: string, field: string) => ({ kind: "error", error: { code, field } });

test("the server settings of the local app are typed and leave the publishing secret out", () => {
  const loaded = loadFrontendEnv({ ...localEnvironment, METADATA_PUBLISHING: "1", PINATA_JWT: "private" });
  assert(loaded.kind === "ok" && loaded.value.APP_ENV === undefined);
  assert.equal(loaded.value.CATALOG_BACKEND_URL, "http://127.0.0.1:3001");
  assert.equal(loaded.value.RPC_MAX_IN_FLIGHT, 12);
  assert.doesNotMatch(JSON.stringify(loaded), /PINATA_JWT|private/);
});

test("any APP_ENV asks for a split deployment, which refuses the local app's settings", () => {
  const loaded = loadFrontendEnv(splitEnvironment);
  assert(loaded.kind === "ok" && loaded.value.APP_ENV === "dev");
  assert.equal(loaded.value.BACKEND_URL, "http://gateway:8080");
  assert.deepEqual(loadFrontendEnv({ ...localEnvironment, APP_ENV: "dev" }), refused("INVALID_SETTING", "RPC_URL"));
  for (const APP_ENV of ["", "prod"])
    assert.deepEqual(loadFrontendEnv({ ...splitEnvironment, APP_ENV }), refused("INVALID_SETTING", "APP_ENV"));
});

test("a refused server setting is named without its value", () => {
  assert.deepEqual(loadFrontendEnv({}), refused("RPC_URL_MISSING", "RPC_URL"));
  assert.deepEqual(
    loadFrontendEnv({ ...localEnvironment, CATALOG_BACKEND_URL: "private" }),
    refused("INVALID_SETTING", "CATALOG_BACKEND_URL"),
  );
  assert.deepEqual(
    loadFrontendEnv({ ...splitEnvironment, RPC_MAX_IN_FLIGHT: "private" }),
    refused("INVALID_SETTING", "RPC_MAX_IN_FLIGHT"),
  );
  for (const input of [undefined, null, "RPC_URL=private"])
    assert.deepEqual(loadFrontendEnv(input), refused("INVALID_SETTING", "ENVIRONMENT"));
});

test("the log level is an optional setting of both deployments, with four values", () => {
  for (const environment of [localEnvironment, splitEnvironment]) {
    const unset = loadFrontendEnv(environment);
    assert(unset.kind === "ok" && !("LOG_LEVEL" in unset.value));
    for (const LOG_LEVEL of ["debug", "info", "warn", "error"] as const) {
      const loaded = loadFrontendEnv({ ...environment, LOG_LEVEL });
      assert(loaded.kind === "ok");
      assert.equal(loaded.value.LOG_LEVEL, LOG_LEVEL);
    }
    assert.deepEqual(loadFrontendEnv({ ...environment, LOG_LEVEL: "verbose" }), refused("INVALID_SETTING", "LOG_LEVEL"));
  }
});

test("the server loads its settings once and keeps them", (t) => {
  const previous = process.env;
  t.after(() => {
    process.env = previous;
  });
  process.env = { ...localEnvironment };
  const first = frontendEnv();
  assert.equal(first.kind, "ok");
  process.env = {};
  assert.equal(frontendEnv(), first);
});

test("the publishing secret is an option: a missing or empty one is none", (t) => {
  const previous = process.env;
  t.after(() => {
    process.env = previous;
  });
  process.env = { ...localEnvironment, PINATA_JWT: "private" };
  assert.deepEqual(metadataToken(), { kind: "some", value: "private" });
  for (const PINATA_JWT of [undefined, ""]) {
    process.env = { ...localEnvironment, PINATA_JWT };
    assert.deepEqual(metadataToken(), { kind: "none" });
  }
});

test("the local app's service requests go to the catalog as they are", async () => {
  const options: RequestInit = { method: "POST", body: "{}" };
  const sent: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    sent.push(String(url), init);
    return new Response(null, { status: 204 });
  };
  assert.equal((await serviceFetch(fetcher, "/api/v1/load?q=a%20b", options, localSettings)).status, 204);
  assert.deepEqual(sent, ["http://127.0.0.1:3001/api/v1/load?q=a%20b", options]);
});

test("refused settings answer 503 and send no service request", async () => {
  const fetcher: typeof fetch = async () => assert.fail("must not send");
  for (const env of [{}, { ...localEnvironment, CATALOG_BACKEND_URL: undefined }, { ...splitEnvironment, APP_ENV: "" }]) {
    const response = await serviceFetch(fetcher, "/api/v1/health", {}, settingsFrom(env));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: "INVALID_SERVICE_CONFIG" });
  }
  // A split deployment also refuses a path outside the service's API.
  assert.equal((await serviceFetch(fetcher, "/internal", {}, settingsFrom(splitEnvironment))).status, 503);
});
