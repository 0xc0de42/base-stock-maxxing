import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createCatalogServer } from "../../../backend/src/http/server.ts";
import { proxyNested } from "../../../frontend/src/fusion/catalog/nested-proxy.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import { localSettings } from "../../helpers/frontend-settings.mts";
import { silentLogger } from "../../helpers/log.mts";

const headers = { "content-type": "application/json" };
const request = { kind: "markets", factory: "0x" + "12".repeat(20), draftKey: "one", selected: [],
  search: "", composition: "all", offset: 0, limit: 10 };
const make = () => new Request("http://app.local/api/v1/nested/catalog", {
  method: "POST", headers: { ...headers, authorization: "secret" }, body: JSON.stringify(request),
});

test("nested endpoints reject raw RPC requests and cross-site POSTs", async t => {
  const server = createCatalogServer(backendSettings(), basePin, silentLogger);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/api/v1/nested/";
  for (const op of ["simulate", "catalog"]) {
    assert.equal((await fetch(base + op)).status, 405);
    const invalid = await fetch(base + op, { method: "POST", headers, body: '{"method":"debug_traceCall"}' });
    assert.equal(invalid.status, 400);
    const cross = await fetch(base + op, { method: "POST", headers: { ...headers, "sec-fetch-site": "cross-site" },
      body: JSON.stringify(request) });
    assert.equal(cross.status, 400);
  }
});

test("nested proxy rejects mismatched pages and sends no browser credentials", async () => {
  const page = { request, execution: { kind: "source-chain" }, block: { number: "1", hash: "0x" + "01".repeat(32) },
    selected: [], total: 0, rows: [], platformTvlUsdc: "0", coverage: "complete" };
  let sent: RequestInit | undefined;
  const good = await proxyNested(make(), "catalog", async (_, init) => { sent = init; return Response.json(page); }, localSettings);
  assert.equal(good.status, 200);
  assert.equal(good.headers.get("cache-control"), "no-store");
  assert.equal(sent?.credentials, "omit");
  assert.equal(new Headers(sent?.headers).has("authorization"), false);
  const stale = await proxyNested(make(), "catalog", async () =>
    Response.json({ ...page, request: { ...request, draftKey: "another draft" } }), localSettings);
  assert.equal(stale.status, 503);
  const expired = await proxyNested(make(), "catalog", async () => new Response(null, { status: 409 }), localSettings);
  assert.equal(expired.status, 409);
  assert.equal((await proxyNested(make(), "simulate")).status, 400);
  assert.equal((await proxyNested(make(), "arbitrary")).status, 404);
});
