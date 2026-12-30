import assert from "node:assert/strict";
import { test } from "node:test";
import { err, none, ok } from "@fusion/catalog-contracts";
import { z } from "zod";
import { frontendEnv, loadFrontendEnv } from "../../../frontend/src/config/env.ts";
import { serviceClient } from "../../../frontend/src/fusion/catalog/service.ts";
import { parseJson } from "../../../packages/http/src/body.ts";
import { localEnvironment, localSettings, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";

const limits = { timeoutMs: 1_000, maxBytes: 1_000 };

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
  assert.equal(loaded.value.BACKEND_URL, "http://backend:3001");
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

test("the local app's service requests go to the catalog as they are", async () => {
  const options = { method: "POST", body: "{}" };
  const sent: unknown[] = [];
  const fetcher: typeof fetch = async (url, { signal, ...init } = {}) => {
    assert(signal instanceof AbortSignal);
    sent.push(String(url), init);
    return new Response(null, { status: 204 });
  };
  const reply = await serviceClient(fetcher, localSettings).send({ url: "/api/v1/load?q=a%20b", ...options, ...limits });
  assert.deepEqual(reply, ok({ status: 204, bytes: new Uint8Array() }));
  assert.deepEqual(sent, ["http://127.0.0.1:3001/api/v1/load?q=a%20b", options]);
});

test("refused settings answer 503 and send no service request", async () => {
  let sent = 0;
  const fetcher: typeof fetch = async () => { sent++; return Response.json({}); };
  const assertRefused = async (env: unknown, url: string) => {
    const http = serviceClient(fetcher, settingsFrom(env));
    const reply = await http.send({ url, ...limits });
    assert(reply.kind === "ok");
    assert.equal(reply.value.status, 503);
    assert.deepEqual(parseJson(reply.value.bytes), ok({ code: "INVALID_SERVICE_CONFIG" }));
    const read = await http.read({ url, ...limits }, z.unknown());
    assert.deepEqual(read, err({ code: "STATUS", status: 503, retryAtMs: none() }));
  };
  for (const env of [{}, { ...localEnvironment, CATALOG_BACKEND_URL: undefined }, { ...splitEnvironment, APP_ENV: "" }])
    await assertRefused(env, "/api/v1/health");
  // A split deployment also refuses a path outside the service's API, and another host.
  await assertRefused(splitEnvironment, "/internal");
  await assertRefused(splitEnvironment, "https://other.example.com/api/v1/health");
  assert.equal(sent, 0);
});

test("a service request that can't be prepared is a failed request, and nothing is sent", async () => {
  let sent = 0;
  const fetcher: typeof fetch = async () => { sent++; return Response.json({}); };
  const cause = new Error("no settings");
  const http = serviceClient(fetcher, () => { throw cause; });
  const failed = err({ code: "NETWORK", during: "request", cause });
  assert.deepEqual(await http.send({ url: "/api/v1/health", ...limits }), failed);
  assert.deepEqual(await http.read({ url: "/api/v1/health", ...limits }, z.unknown()), failed);
  assert.equal(sent, 0);
});

test("direct demo and dev bindings reject alternate services and private node ports", () => {
  const demo = { ...splitEnvironment, APP_ENV: "demo", APP_HOST: "127.0.0.1", BACKEND_URL: "http://127.0.0.1:3001" };
  const loaded = loadFrontendEnv(demo);
  assert(loaded.kind === "ok" && loaded.value.APP_ENV === "demo");
  assert.equal(loaded.value.BACKEND_AUTH_MODE, "token");
  assert.equal(loaded.value.WALLET_RPC_URL, "http://127.0.0.1:8546");
  for (const env of [demo, splitEnvironment]) {
    for (const BACKEND_URL of ["http://gateway:8080", "http://other:3001"])
      assert.deepEqual(loadFrontendEnv({ ...env, BACKEND_URL }), refused("INVALID_SETTING", "BACKEND_URL"));
    for (const WALLET_RPC_URL of ["http://127.0.0.1:8545", "http://127.0.0.1:18567", "http://anvil:8545"])
      assert.deepEqual(loadFrontendEnv({ ...env, WALLET_RPC_URL }), refused("INVALID_SETTING", "WALLET_RPC_URL"));
    assert.deepEqual(loadFrontendEnv({ ...env, BACKEND_SERVICE_TOKEN: "" }), refused("INVALID_SETTING", "BACKEND_SERVICE_TOKEN"));
  }
});
