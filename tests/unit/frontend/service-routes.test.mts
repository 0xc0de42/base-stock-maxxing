import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { assetDestinationQuery } from "@fusion/catalog-contracts";
import { POST as routeCheck } from "../../../frontend/app/api/v1/assets/route-check/route.ts";
import { createCatalogProxy } from "../../../frontend/src/fusion/catalog/backend-proxy.ts";
import { createAssetLoadProxy } from "../../../frontend/src/fusion/catalog/load-proxy.ts";
import { proxyNested } from "../../../frontend/src/fusion/catalog/nested-proxy.ts";
import { createPublicConfig } from "../../../frontend/src/fusion/live/server/publicConfig.ts";
import { localEnvironment, localSettings, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";

// The route check is a route file, so it reads the settings of the process.
Object.assign(process.env, localEnvironment);

const address = (byte: string) => "0x" + byte.repeat(20);
const query = assetDestinationQuery({ chainId: 8453, deploymentId: "base" }, "clanker");
const page = { kind: "markets", factory: address("11"), search: "", composition: "all", selected: [], draftKey: "one", limit: 10, offset: 0 };
const action = { kind: "redeem", sender: address("11"), blockHash: "0x" + "ab".repeat(32), vault: address("22"), shares: "12", limit: "9", deadline: "123" };
const invalidQuery = { status: 400, body: { code: "INVALID_QUERY" } };

type Route = {
  name: string;
  path: string;
  /** What the browser sends, for a route that takes a body. */
  input?: object;
  call(request: Request): Promise<Response>;
  /** A usable reply of the service, and what the browser gets for it. */
  reply: { status: number; body: object };
  answer?: { status: number; body: object };
  /** The largest reply the route reads. */
  replyBytes: number;
  /** The largest request the route reads. */
  requestBytes?: number;
  /** The status and code of the answer to every failure of the service. */
  failed: { status: number; code: string };
};
const routes: Route[] = [
  {
    name: "asset lists", path: "/api/v1/load", input: { version: 2, kind: "query", query },
    call: (request) => createAssetLoadProxy(fetch, "/api/v1/load", localSettings)(request),
    reply: invalidQuery, replyBytes: 8_000_000, requestBytes: 16_384, failed: { status: 503, code: "ASSETS_UNAVAILABLE" },
  },
  {
    name: "assets", path: "/api/v1/assets?q=hello",
    call: (request) => createCatalogProxy("/api/v1/assets", fetch, localSettings)(request),
    reply: invalidQuery, replyBytes: 2_000_000, failed: { status: 503, code: "CATALOG_UNAVAILABLE" },
  },
  {
    name: "health", path: "/api/v1/health",
    call: (request) => createCatalogProxy("/api/v1/health", fetch, localSettings)(request),
    reply: { status: 200, body: { status: "ok", catalogProtocolVersion: 1 } }, replyBytes: 2_000_000,
    failed: { status: 503, code: "CATALOG_UNAVAILABLE" },
  },
  {
    name: "nested catalog", path: "/api/v1/nested/catalog", input: page,
    call: (request) => proxyNested(request, "catalog", fetch, localSettings),
    reply: { status: 200, body: { request: page, execution: { kind: "source-chain" }, block: { number: "1", hash: "0x" + "01".repeat(32) },
      selected: [], total: 0, rows: [], platformTvlUsdc: "0", coverage: "complete" } },
    replyBytes: 8_000_000, requestBytes: 16_384, failed: { status: 503, code: "UNAVAILABLE" },
  },
  {
    name: "simulation", path: "/api/v1/nested/simulate", input: action,
    call: (request) => proxyNested(request, "simulate", fetch, localSettings),
    reply: { status: 200, body: { kind: "unknown" } }, answer: { status: 200, body: { kind: "error", error: { code: "INCOMPLETE" } } },
    replyBytes: 8_000_000, requestBytes: 16_384, failed: { status: 503, code: "UNAVAILABLE" },
  },
  {
    name: "route check", path: "/api/v1/assets/route-check",
    input: { readOnly: true, chainId: 31337, factory: address("11"), executor: address("22"), token: address("33") },
    call: routeCheck,
    reply: { status: 200, body: { status: "unavailable", reason: "NO_LAUNCH" } }, replyBytes: 1_024, requestBytes: 1_024,
    failed: { status: 200, code: "RPC_FAILURE" },
  },
];

const encode = (value: object) => new TextEncoder().encode(JSON.stringify(value));
/** The same JSON with spaces after it, so that only its size changes. */
function padded(value: object, size: number) {
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(encode(value));
  return bytes;
}
/** JSON text with a byte that is not UTF-8 inside a string. */
const notUtf8 = new Uint8Array([...new TextEncoder().encode('{"note":"'), 0xff, ...new TextEncoder().encode('"}')]);

function request(route: Route, body: BodyInit | null = route.input ? encode(route.input) : null, signal?: AbortSignal) {
  const headers = { "content-type": "application/json", cookie: "session=private", authorization: "Bearer private" };
  return new Request("http://app.local" + route.path, { method: route.input ? "POST" : "GET", headers, body, signal });
}
/** Replaces the server's fetch. Like the real one, it refuses a request whose signal has ended. */
function answer(t: TestContext, reply: () => Response) {
  return t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return reply();
  });
}
/** A reply whose connection drops after the first bytes. */
function brokenReply(status = 200): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(new TypeError("terminated"));
      sent = true;
      controller.enqueue(new TextEncoder().encode("{"));
    },
  });
  return new Response(body, { status });
}
async function assertFailed(route: Route, response: Response, message: string) {
  const body: { code?: string; reason?: string } = await response.json();
  assert.deepEqual({ status: response.status, code: body.code ?? body.reason }, route.failed, `${route.name}: ${message}`);
  assert.equal(response.headers.get("cache-control"), "no-store");
}

for (const route of routes) {
  test(`${route.name}: the route asks the service once, without the browser's credentials, uncached and for at most 45 seconds`, async (t) => {
    const timeout = t.mock.method(AbortSignal, "timeout");
    const fetched = answer(t, () => Response.json(route.reply.body, { status: route.reply.status }));
    const response = await route.call(request(route));
    const expected = route.answer ?? route.reply;
    assert.equal(response.status, expected.status);
    assert.deepEqual(await response.json(), expected.body);
    assert.equal(response.headers.get("cache-control"), "no-store");

    assert.equal(fetched.mock.callCount(), 1);
    const [url, init] = fetched.mock.calls[0].arguments;
    assert.equal(String(url), localEnvironment.CATALOG_BACKEND_URL + route.path);
    assert.equal(init?.method ?? "GET", route.input ? "POST" : "GET");
    assert.deepEqual(init?.body === undefined ? undefined : JSON.parse(String(init.body)), route.input);
    const headers = new Headers(init?.headers);
    assert.deepEqual([headers.has("cookie"), headers.has("authorization")], [false, false]);
    assert.deepEqual([init?.credentials, init?.redirect, init?.cache], ["omit", "error", "no-store"]);
    assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[45_000]]);
  });

  test(`${route.name}: every failure of the service gets the route's own answer`, async (t) => {
    let reply: () => Response = () => { throw new TypeError("offline"); };
    answer(t, () => reply());
    await assertFailed(route, await route.call(request(route)), "offline");
    for (const [message, next] of [
      ["the connection drops in the middle of the reply", () => brokenReply()],
      ["not JSON", () => new Response("<html>")],
      ["no body", () => new Response(null)],
      ["not UTF-8", () => new Response(notUtf8)],
      ["an unknown status", () => Response.json({ code: "BROKEN" }, { status: 502 })],
      ["one byte too large", () => new Response(padded(route.reply.body, route.replyBytes + 1), { status: route.reply.status })],
    ] as const) {
      reply = next;
      await assertFailed(route, await route.call(request(route)), message);
    }
    reply = () => new Response(padded(route.reply.body, route.replyBytes), { status: route.reply.status });
    const largest = await route.call(request(route));
    assert.deepEqual(await largest.json(), (route.answer ?? route.reply).body, "the largest reply is read");
    const left = new AbortController();
    const abandoned = request(route, undefined, left.signal);
    reply = () => { left.abort(); throw new DOMException("Left", "AbortError"); };
    await assertFailed(route, await route.call(abandoned), "the visitor left");
    t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("Too late", "TimeoutError")));
    await assertFailed(route, await route.call(request(route)), "timed out");
  });

  const { input, requestBytes } = route;
  if (input === undefined || requestBytes === undefined) continue;
  test(`${route.name}: a request the route can't read is refused and nothing is sent`, async (t) => {
    const fetched = answer(t, () => Response.json(route.reply.body, { status: route.reply.status }));
    for (const body of ["{", "", null, notUtf8, padded(input, requestBytes + 1)]) {
      const response = await route.call(request(route, body));
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { code: "INVALID_QUERY" });
    }
    assert.equal(fetched.mock.callCount(), 0);
    await route.call(request(route, padded(input, requestBytes)));
    assert.equal(fetched.mock.callCount(), 1, "the largest request is sent");
  });
}

test("a health reply that is not UTF-8 is refused instead of repaired", async (t) => {
  const text = new TextEncoder().encode('{"status":"ok","catalogProtocolVersion":1,"note":"?"}');
  let bytes = text;
  answer(t, () => new Response(bytes));
  assert.equal((await routes[2].call(request(routes[2]))).status, 200);
  bytes = text.map((byte) => (byte === 0x3f ? 0xff : byte));
  await assertFailed(routes[2], await routes[2].call(request(routes[2])), "not UTF-8");
});

test("the nested catalog passes on an expired page without reading the rest of the reply", async (t) => {
  answer(t, () => brokenReply(409));
  const catalog = await proxyNested(request(routes[3]), "catalog", fetch, localSettings);
  assert.equal(catalog.status, 409);
  assert.deepEqual(await catalog.json(), { code: "STALE_CURSOR" });
  const simulation = await proxyNested(request(routes[4]), "simulate", fetch, localSettings);
  assert.equal(simulation.status, 503);
});

test("the configuration names why the runtime can't be read, and waits 25 seconds for it", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout");
  let reply: () => Response = () => { throw new TypeError("fetch failed"); };
  const fetched = answer(t, () => reply());
  const message = async () => {
    const body: unknown = await (await createPublicConfig(settingsFrom(splitEnvironment))()).json();
    assert(body && typeof body === "object" && "configured" in body && "message" in body);
    assert.equal(body.configured, false);
    return body.message;
  };
  assert.equal(await message(), "fetch failed");
  assert.equal(String(fetched.mock.calls[0].arguments[0]), splitEnvironment.BACKEND_URL + "/api/v1/runtime");
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[25_000]]);
  for (const [expected, next] of [
    ["terminated", () => brokenReply()],
    ["Runtime unavailable", () => brokenReply(502)],
    ["Body limit exceeded", () => new Response(padded({}, 1_000_001))],
    ["Invalid runtime", () => new Response(padded({}, 1_000_000))],
  ] as const) {
    reply = next;
    assert.equal(await message(), expected);
  }
  reply = () => new Response("<html>");
  assert.match(String(await message()), /is not valid JSON/);
  t.mock.method(AbortSignal, "timeout", () =>
    AbortSignal.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
  assert.equal(await message(), "The operation was aborted due to timeout");
});
