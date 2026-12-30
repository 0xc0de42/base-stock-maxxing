import { proxySettings, apiHeaders } from "../../helpers/api-listener.mts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalogProxy } from "../../../frontend/src/fusion/catalog/backend-proxy.ts";
import { decodeCatalogResponse } from "@fusion/catalog-contracts";
test("same-origin proxy retains validated errors and bounds failures without forwarding credentials", async () => {
  const request = new Request("http://frontend.test/api/v1/assets?q=hello", {
    headers: { cookie: "session=secret", authorization: "Bearer secret" },
  });
  const proxy = createCatalogProxy(
    "/api/v1/assets",
    async (url, options) => {
      assert.equal(new URL(String(url)).search, "?q=hello");
      assert.equal(new Headers(options?.headers).get("cookie"), null);
      assert.equal(new Headers(options?.headers).get("authorization"), apiHeaders.authorization);
      assert.equal(options?.redirect, "error");
      assert(options?.signal);
      return Response.json({ code: "INVALID_QUERY" }, { status: 400 });
    },
    proxySettings,
  );
  assert.equal((await proxy(request)).status, 400);
  let fetchedInvalid = false;
  const invalid = await createCatalogProxy(
    "/api/v1/assets",
    async () => {
      fetchedInvalid = true;
      throw new Error("must not fetch");
    },
    proxySettings,
  )(new Request("http://frontend.test/api/v1/assets?sources=bogus"));
  assert.equal(invalid.status, 400);
  assert.equal(fetchedInvalid, false);
  for (const fetcher of [
    async () => {
      throw new TypeError("connection refused");
    },
    async () => {
      throw new DOMException("deadline", "TimeoutError");
    },
    async () => new Response("not JSON"),
    async () => Response.json({ invented: true }),
    async () => new Response("x".repeat(2_000_001)),
  ]) {
    const unavailable = await createCatalogProxy("/api/v1/assets", fetcher, proxySettings)(request);
    assert.equal(unavailable.status, 503);
    const body: unknown = await unavailable.json();
    const result = decodeCatalogResponse({ status: unavailable.status, body });
    if (result.kind !== "ok" || result.value.status !== 503)
      assert.fail("The proxy must answer with the service's own error");
    assert.equal(result.value.body.code, "CATALOG_UNAVAILABLE");
  }
});
