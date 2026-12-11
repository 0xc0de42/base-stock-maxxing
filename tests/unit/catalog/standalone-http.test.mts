import { createCatalogClient } from "../../../frontend/src/fusion/catalog/snapshot-client.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createCatalogServer } from "../../../backend/src/http.ts";
import { createCatalogHandler, createCatalogService } from "../../../backend/src/catalog/service.ts";
import { createCatalogProxy } from "../../../frontend/src/fusion/catalog/backend-proxy.ts";
import { decodeCatalogResponse, err, none, ok } from "@fusion/catalog-contracts";

test("standalone HTTP serves health, validates query and preserves partial/error protocol", async t => {
  const server = createCatalogServer(createCatalogHandler(createCatalogService(async source => source === "bankr"
    ? err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() })
    : ok({ rows: [], next: none(), fetchedAtMs: Date.now() }))));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(e => e ? reject(e) : resolve()); }));
  const address = server.address(); assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const health = await fetch(`${origin}/api/v1/health`);
  assert.deepEqual(await health.json(), { status: "ok", catalogProtocolVersion: 1 });
  const partial = await fetch(`${origin}/api/v1/assets?sources=clanker,bankr`);
  assert.equal(partial.status, 200); assert.equal(partial.headers.get("cache-control"), "no-store");
  const decoded = decodeCatalogResponse({ status: partial.status, body: await partial.json() });
  assert.equal(decoded.kind, "ok");
  if (decoded.kind === "ok" && decoded.value.status === 200) assert.equal(decoded.value.body.page.coverage, "partial");
  assert.equal((await fetch(`${origin}/api/v1/assets?limit=0`)).status, 400);
  assert.equal((await fetch(`${origin}/api/v1/assets?sources=bankr`)).status, 503);
  assert.equal((await fetch(`${origin}/missing`)).status, 404);
  assert.equal((await fetch(`${origin}/api/v1/assets`, { method: "POST" })).status, 405);
});

test("same-origin proxy retains validated errors and bounds failures without forwarding credentials", async () => {
  const request = new Request("http://frontend.test/api/v1/assets?q=hello", { headers: { cookie: "session=secret", authorization: "Bearer secret" } });
  const proxy = createCatalogProxy("/api/v1/assets", async (url, options) => {
    assert.equal(new URL(String(url)).search, "?q=hello");
    assert.equal(new Headers(options?.headers).get("cookie"), null);
    assert.equal(new Headers(options?.headers).get("authorization"), null);
    assert.equal(options?.redirect, "error"); assert(options?.signal);
    return Response.json({ code: "INVALID_QUERY" }, { status: 400 });
  });
  assert.equal((await proxy(request)).status, 400);
  let fetchedInvalid = false;
  const invalid = await createCatalogProxy("/api/v1/assets", async () => { fetchedInvalid = true; throw new Error("must not fetch"); })(new Request("http://frontend.test/api/v1/assets?sources=bogus"));
  assert.equal(invalid.status, 400); assert.equal(fetchedInvalid, false);
  for (const fetcher of [
    async () => { throw new TypeError("connection refused"); },
    async () => { throw new DOMException("deadline", "TimeoutError"); },
    async () => new Response("not JSON"),
    async () => Response.json({ invented: true }),
    async () => new Response("x".repeat(2_000_001)),
  ]) {
    const unavailable = await createCatalogProxy("/api/v1/assets", fetcher)(request);
    assert.equal(unavailable.status, 503);
    const body: unknown = await unavailable.json();
    assert.equal(decodeCatalogResponse({ status: unavailable.status, body }).kind, "ok");
    const client = createCatalogClient(async (url, options) => createCatalogProxy("/api/v1/assets", fetcher)(new Request(new URL(String(url), "http://frontend.test"), options)));
    const result = await client.read({ search: "", sources: ["stocks"], sort: "provider-ranking", pageSize: 20, cursor: none() }, new AbortController().signal);
    assert.equal(result.kind, "error");
    if (result.kind === "error") assert.equal(result.error.code, "CATALOG_UNAVAILABLE");
  }
});
