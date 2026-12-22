import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { serviceFetch } from "../../frontend/src/fusion/catalog/service.js";
import { createCatalogProxy } from "../../frontend/src/fusion/catalog/backend-proxy.js";

test("split frontend uses only the configured service and does not leak browser credentials", async (t) => {
  const saved = process.env;
  t.after(() => {
    process.env = saved;
  });
  process.env = {
    ...parseEnv(readFileSync("deploy/env/dev/frontend.env.example", "utf8")),
    BACKEND_SERVICE_TOKEN: "x".repeat(32),
  };
  let calls = 0;
  const fake: typeof fetch = async (target, options) => {
    calls++;
    assert.equal(String(target), "http://gateway:8080/api/v1/health");
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("authorization"), "Bearer " + "x".repeat(32));
    assert.equal(headers.has("cookie"), false);
    assert.equal(options?.redirect, "error");
    return Response.json({ status: "ok", catalogProtocolVersion: 1 });
  };
  const request = new Request("http://127.0.0.1:34177/api/v1/health", {
    headers: { cookie: "session=private", authorization: "Bearer bogus" },
  });
  const health = createCatalogProxy("/api/v1/health", fake);
  assert.equal((await health(request)).status, 200);
  assert.equal(
    (await serviceFetch(fake, new URL("https://other.example.com/api/v1/health"), {})).status,
    503,
  );
  assert.equal(calls, 1);
  process.env.RPC_URL = "http://127.0.0.1:8545";
  assert.equal((await health(request)).status, 503);
  assert.equal(calls, 1);
});
