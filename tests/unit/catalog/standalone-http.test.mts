import { createCatalogClient } from "../../../frontend/src/fusion/catalog/snapshot-client.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { createCatalogServer } from "../../../backend/src/http/server.ts";
import { createCatalogHandler, createCatalogService } from "../../../backend/src/catalog/service.ts";
import { createCatalogProxy } from "../../../frontend/src/fusion/catalog/backend-proxy.ts";
import { decodeCatalogResponse, err, none, ok, some, type Option } from "@fusion/catalog-contracts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import { localSettings } from "../../helpers/frontend-settings.mts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { testDouble } from "../../helpers/test-double.cts";
import type { IndexedCatalog } from "../../../backend/src/catalog/runtime.ts";

test("standalone HTTP serves health, validates query and preserves partial/error protocol", async t => {
  const server = createCatalogServer(backendSettings(), basePin, silentLogger, { catalog: createCatalogHandler(createCatalogService(async source => source === "stocks"
    ? err({ source, code: "SOURCE_UNAVAILABLE", retryAtMs: none() })
    : ok({ rows: [], next: none(), fetchedAtMs: Date.now() }))) });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(e => e ? reject(e) : resolve()); }));
  const address = server.address(); assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const health = await fetch(`${origin}/api/v1/health`);
  assert.deepEqual(await health.json(), { status: "ok", catalogProtocolVersion: 1 });
  assert.equal((await fetch(`${origin}/api/v1/assets?sources=bankr`)).status, 400);
  const partial = await fetch(`${origin}/api/v1/assets?sources=clanker,stocks`);
  assert.equal(partial.status, 200); assert.equal(partial.headers.get("cache-control"), "no-store");
  const decoded = decodeCatalogResponse({ status: partial.status, body: await partial.json() });
  assert.equal(decoded.kind, "ok");
  if (decoded.kind === "ok" && decoded.value.status === 200) assert.equal(decoded.value.body.page.coverage, "partial");
  assert.equal((await fetch(`${origin}/api/v1/assets?limit=0`)).status, 400);
  assert.equal((await fetch(`${origin}/api/v1/assets?sources=stocks`)).status, 503);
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
  }, localSettings);
  assert.equal((await proxy(request)).status, 400);
  let fetchedInvalid = false;
  const invalid = await createCatalogProxy("/api/v1/assets", async () => { fetchedInvalid = true; throw new Error("must not fetch"); }, localSettings)(new Request("http://frontend.test/api/v1/assets?sources=bogus"));
  assert.equal(invalid.status, 400); assert.equal(fetchedInvalid, false);
  for (const fetcher of [
    async () => { throw new TypeError("connection refused"); },
    async () => { throw new DOMException("deadline", "TimeoutError"); },
    async () => new Response("not JSON"),
    async () => Response.json({ invented: true }),
    async () => new Response("x".repeat(2_000_001)),
  ]) {
    const unavailable = await createCatalogProxy("/api/v1/assets", fetcher, localSettings)(request);
    assert.equal(unavailable.status, 503);
    const body: unknown = await unavailable.json();
    assert.equal(decodeCatalogResponse({ status: unavailable.status, body }).kind, "ok");
    const client = createCatalogClient(async (url, options) => createCatalogProxy("/api/v1/assets", fetcher, localSettings)(new Request(new URL(String(url), "http://frontend.test"), options)));
    const result = await client.read({ search: "", sources: ["stocks"], sort: "provider-ranking", pageSize: 20, cursor: none() }, new AbortController().signal);
    assert.equal(result.kind, "error");
    if (result.kind === "error") assert.equal(result.error.code, "CATALOG_UNAVAILABLE");
  }
});

test("route checks accept local identities only and report when the launch index is missing", async t => {
  const server = createCatalogServer(backendSettings(), basePin, silentLogger);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/api/v1/assets/route-check`;
  const request = { chainId: 31337, factory: "0x" + "1".repeat(40), executor: "0x" + "2".repeat(40), token: "0x" + "3".repeat(40) };
  const post = (input: unknown, site = "same-origin") => fetch(endpoint, { method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": site }, body: JSON.stringify(input) });
  assert.equal((await fetch(endpoint)).status, 405);
  assert.equal((await post({ ...request, chainId: 8453 })).status, 400);
  assert.equal((await post({ ...request, data: "0xabcd" })).status, 400);
  assert.equal((await post(request, "cross-site")).status, 400);
  const response = await post(request);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { status: "unavailable", reason: "INDEX_UNAVAILABLE" });
});

test("a load indexes the launch tokens it names before its handler runs, and hands the body on unchanged", async t => {
  const events: string[] = [];
  const index = testDouble<IndexedCatalog>({ prioritize: async (token: string) => { await setImmediate(); events.push(`indexed ${token}`); } });
  const handler = (name: string) => async (request: Request) => {
    events.push(`${name} ${request.method} ${new URL(request.url).pathname} ${await request.text()}`);
    return Response.json({ name }, { status: 409 });
  };
  const server = createCatalogServer(backendSettings(), basePin, silentLogger, { index, load: handler("load"), trending: handler("trending") });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== "string");
  const post = async (path: string, body: string) => {
    events.length = 0;
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", body });
    return { status: response.status, body: await response.json(), events: [...events] };
  };
  const token = "0x" + "ab".repeat(20);
  const lookup = JSON.stringify({ version: 2, kind: "lookup", scope: { chainId: 8453, deploymentId: "base" }, addresses: [token] });
  assert.deepEqual(await post("/api/v1/load", lookup),
    { status: 409, body: { name: "load" }, events: [`indexed ${token}`, `load POST /api/v1/load ${lookup}`] });
  assert.deepEqual(await post("/api/v1/assets/trending", "{"),
    { status: 409, body: { name: "trending" }, events: ["trending POST /api/v1/assets/trending {"] });
});

test("an active index without a verifier reports disabled registration separately", async t => {
  const { startIndexedCatalog } = await import("../../../backend/src/catalog/runtime.ts");
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const started = await startIndexedCatalog(backendSettings({ CLANKER_INDEX_FILE: ":memory:", RPC_URL: "http://127.0.0.1:12345" }), basePin, silentLogger, { from: none() });
  assert(started.kind === "ok" && started.value.kind === "some");
  const runtime = started.value.value;
  t.after(() => runtime.stop());
  const address = "0x" + "1".repeat(40);
  assert.deepEqual(await runtime.check({ chainId: 31337, factory: address, executor: address, token: address }),
    { status: "unavailable", reason: "REGISTRATION_DISABLED" });
});

test("the launch index is absent without its file and refuses a wrong setup with a code", async () => {
  const { startIndexedCatalog } = await import("../../../backend/src/catalog/runtime.ts");
  const start = (patch: Parameters<typeof backendSettings>[0], from: Option<number> = none()) =>
    startIndexedCatalog(backendSettings(patch), basePin, silentLogger, { from });
  const CLANKER_INDEX_FILE = ":memory:";
  assert.deepEqual(await start({}), ok(none()));
  assert.deepEqual(await start({ CLANKER_INDEX_FILE, RPC_URL: "https://example.invalid" }), err("RPC_URL_INVALID"));
  assert.deepEqual(await start({ CLANKER_INDEX_FILE }, some(1)), err("INDEX_START_BELOW_DEPLOYMENTS"));
  assert.deepEqual(await start({ CLANKER_INDEX_FILE }, some(basePin.blockNumber + 1)), err("INDEX_START_ABOVE_PIN"));
  // A file can't be the index's directory.
  assert.deepEqual(await start({ CLANKER_INDEX_FILE: "package.json/index" }), err("INDEX_OPEN_FAILED"));
  assert.deepEqual(await start({ CLANKER_INDEX_FILE, FUSION_LOCAL_ROUTE_REGISTRATION: "1" }), err("DEPLOYMENT_UNAVAILABLE"));
});

test("each index job logs the cause of a defect and runs again", async t => {
  const { startIndexedCatalog } = await import("../../../backend/src/catalog/runtime.ts");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { logger, lines } = recordedLog();
  const defect = new Error("broken job");
  let runs = 0;
  const maintenance = { track() {}, async tryRun(): Promise<boolean> { runs++; throw defect; } };
  const started = await startIndexedCatalog(backendSettings({ CLANKER_INDEX_FILE: ":memory:" }), basePin, logger, { from: none(), maintenance });
  assert(started.kind === "ok" && started.value.kind === "some");
  const runtime = started.value.value;
  t.after(() => runtime.stop());
  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  // With maintenance, the last job starts after 25 seconds. A job runs again 30 seconds after a defect.
  await advance(25_000);
  const error = { name: "Error", message: "broken job", stack: defect.stack };
  const line = (source: string) => ({ level: "warn", event: "catalog.index.retry", code: "UNEXPECTED", source, error });
  assert.deepEqual(new Set(lines), new Set(["approved", "pairs", "history", "priority"].map(line)));
  assert.equal(runs, 4);
  await advance(30_000);
  assert.equal(runs, 8);
  // A job that keeps failing logs at most once a minute.
  assert.equal(lines.length, 4);
});

test("a launch index database that can't be opened or read is logged with its cause, without the file's path", async t => {
  const { startIndexedCatalog } = await import("../../../backend/src/catalog/runtime.ts");
  const dir = mkdtempSync(join(tmpdir(), "index-storage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const { logger, lines } = recordedLog();
  const file = join(dir, "index"), database = file + "." + basePin.blockHash;
  const start = (CLANKER_INDEX_FILE: string) =>
    startIndexedCatalog(backendSettings({ CLANKER_INDEX_FILE }), basePin, logger, { from: none() });
  const storage = () => lines.filter(line => line.code === "STORAGE").map(({ level, event, source, error }) => {
    assert(error && typeof error === "object" && "message" in error);
    return [level, event, source, error.message];
  });
  const started = await start(file);
  assert(started.kind === "ok" && started.value.kind === "some");
  const runtime = started.value.value;
  t.after(() => runtime.stop());
  const db = new DatabaseSync(database);
  try { db.exec("DROP TABLE launches"); } finally { db.close(); }
  // The approved and pair jobs both read the launches within a second.
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.deepEqual(storage(), ["approved", "pairs"].map(source =>
    ["warn", "catalog.index.retry", source, "no such table: launches"]));
  lines.length = 0;
  assert.deepEqual(await start(join(database, "index")), err("INDEX_OPEN_FAILED"));
  assert.deepEqual(storage(), [["error", "catalog.index.open.failed", undefined, "Can't create the index directory: EEXIST"]]);
  assert(!JSON.stringify(lines).includes(dir));
});

test("an unexpected error answers a generic 500 and logs its cause", async t => {
  const { logger, lines } = recordedLog();
  const error = new Error("private detail");
  const server = createCatalogServer(backendSettings(), basePin, logger, { catalog: async () => { throw error; } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/assets`);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { code: "INTERNAL_ERROR" });
  assert.deepEqual(lines, [{ level: "error", event: "catalog.http.unexpected",
    error: { name: "Error", message: "private detail", stack: error.stack } }]);
});

test("health, runtime and identity answer 503 while the fork is unverified, and a generic 500 when its check fails unexpectedly", async t => {
  const { logger, lines } = recordedLog();
  const cause = new Error("private detail");
  let unexpected = false;
  const failure = err({ code: "UNEXPECTED" as const, cause });
  const server = createCatalogServer(backendSettings(), basePin, logger, {
    ready: async () => unexpected ? failure : ok(false),
    runtime: async () => unexpected ? failure : ok(none()),
    identity: async () => assert.fail("identity must stay behind the runtime check"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api/v1/`;
  async function answers() {
    const found = [];
    for (const route of ["health", "runtime", "identity"]) {
      const response = await fetch(base + route);
      assert.equal(response.headers.get("cache-control"), "no-store");
      found.push([response.status, await response.json()]);
    }
    return found;
  }
  assert.deepEqual(await answers(), [
    [503, { status: "unavailable", code: "FORK_UNAVAILABLE" }],
    [503, { code: "FORK_UNAVAILABLE" }],
    [503, { code: "FORK_UNAVAILABLE" }],
  ]);
  assert.deepEqual(lines, []);
  unexpected = true;
  assert.deepEqual(await answers(), Array(3).fill([500, { code: "INTERNAL_ERROR" }]));
  assert.deepEqual(lines, Array(3).fill({ level: "error", event: "catalog.http.unexpected",
    error: { name: "Error", message: "private detail", stack: cause.stack } }));
});

test("a catalog error with the headers already sent closes the connection instead of adding an error body", async t => {
  const { logger, lines } = recordedLog();
  const server = createCatalogServer(backendSettings(), basePin, logger, { catalog: async () => { throw new Error("late"); } });
  server.prependListener("request", (_request, response) => { response.writeHead(200).write("partial"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  await assert.rejects(async () => (await fetch(`http://127.0.0.1:${address.port}/api/v1/assets`)).text());
  assert.deepEqual(lines.map(line => line.event), ["catalog.http.unexpected"]);
});
