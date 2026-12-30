import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { assetDestinationQuery, nestedActionSchema, nestedCatalogRequestSchema } from "@fusion/catalog-contracts";
import { createAssetClient } from "../../../frontend/src/fusion/assets/client.ts";
import { requestCatalogPage } from "../../../frontend/src/fusion/catalog/nestedCatalog.ts";
import { requestSimulation } from "../../../frontend/src/fusion/index/requestSimulation.ts";
import { registerVaultRoute, requestVaultRoute } from "../../../frontend/src/fusion/index/routeCheck.ts";

const address = (byte: string) => "0x" + byte.repeat(20);
const action = nestedActionSchema.parse({
  kind: "redeem", sender: address("11"), blockHash: "0x" + "ab".repeat(32),
  vault: address("22"), shares: "12", limit: "9", deadline: "123",
});
const routeRequest = { chainId: 31337, factory: address("11"), executor: address("22"), token: address("33") } as const;
const catalogRequest = nestedCatalogRequestSchema.parse({
  kind: "markets", factory: address("11"), search: "", composition: "all", selected: [], draftKey: "markets", limit: 10, offset: 0,
});
const query = assetDestinationQuery({ chainId: 8453, deploymentId: "base" }, "clanker");
const retry = { status: "retry", reason: "RPC_FAILURE" };
const failed = (code: string) => ({ kind: "error", error: { code } });

/** Each request of the page, with what its caller gets for every way it can fail. */
const requests = [
  {
    name: "asset lists", path: "/api/v1/load", timeoutMs: 46_000,
    send: (signal: AbortSignal): Promise<unknown> => createAssetClient().read({ version: 2, kind: "query", query }, signal),
    offline: failed("NETWORK_ERROR"), timedOut: failed("NETWORK_ERROR"), broken: failed("INVALID_CONTRACT"),
    malformed: failed("INVALID_CONTRACT"), cancelled: failed("CANCELLED"), refused: failed("INVALID_CONTRACT"),
  },
  {
    name: "nested catalog", path: "/api/v1/nested/catalog", timeoutMs: 47_000,
    send: (signal: AbortSignal): Promise<unknown> => requestCatalogPage({ request: catalogRequest, execution: { kind: "source-chain" } }, signal),
    offline: failed("UNAVAILABLE"), timedOut: failed("TIMEOUT"), broken: failed("UNAVAILABLE"),
    malformed: failed("INVALID_RESPONSE"), cancelled: failed("CANCELLED"), refused: failed("INVALID_QUERY"),
  },
  {
    name: "simulation", path: "/api/v1/nested/simulate", timeoutMs: 47_000,
    send: (signal: AbortSignal): Promise<unknown> => requestSimulation(action, signal),
    offline: failed("RPC_UNAVAILABLE"), timedOut: failed("TIMEOUT"), broken: failed("RPC_UNAVAILABLE"),
    malformed: failed("RPC_UNAVAILABLE"), cancelled: failed("CANCELLED"), refused: failed("INVALID_ACTION"),
  },
  {
    name: "route check", path: "/api/v1/assets/route-check", timeoutMs: 47_000,
    send: (signal: AbortSignal): Promise<unknown> => requestVaultRoute(routeRequest, signal),
    offline: retry, timedOut: retry, broken: retry, malformed: retry, cancelled: retry, refused: retry,
  },
  {
    name: "single registration", path: "/api/v1/assets/route-register", timeoutMs: 47_000,
    send: (signal: AbortSignal): Promise<unknown> => registerVaultRoute(routeRequest, signal),
    offline: retry, timedOut: retry, broken: retry, malformed: retry, cancelled: retry, refused: retry,
  },
];

const open = () => new AbortController().signal;
/** Replaces the browser's fetch. Like the real one, it refuses a request whose signal has ended. */
function answer(t: TestContext, reply: () => Response | Promise<Response>) {
  return t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return reply();
  });
}
/** A reply whose connection drops after the first bytes. */
function brokenReply(): Response {
  let sent = false;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(new TypeError("terminated"));
      sent = true;
      controller.enqueue(new TextEncoder().encode('{"kind":'));
    },
  }));
}

for (const request of requests) {
  test(`${request.name}: the page asks its own origin once, with the session, uncached and with its own time limit`, async (t) => {
    const timeout = t.mock.method(AbortSignal, "timeout");
    const fetched = answer(t, () => Response.json({}));
    await request.send(open());
    assert.equal(fetched.mock.callCount(), 1);
    const [url, init] = fetched.mock.calls[0].arguments;
    assert.equal(url, request.path);
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("content-type"), "application/json");
    assert.equal(init?.credentials, "same-origin");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    const body: unknown = JSON.parse(String(init?.body));
    assert.equal(typeof body, "object");
    if (request.name === "route check") assert.deepEqual(body, { ...routeRequest, readOnly: true });
    if (request.name === "single registration") assert.deepEqual(body, routeRequest);
    assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[request.timeoutMs]]);
  });

  test(`${request.name}: each way to fail keeps its own answer`, async (t) => {
    const fetched = answer(t, () => { throw new TypeError("offline"); });
    const respond = (reply: () => Response) => fetched.mock.mockImplementation(async (_url, init) => {
      init?.signal?.throwIfAborted();
      return reply();
    });
    assert.deepEqual(await request.send(open()), request.offline, "offline");
    respond(brokenReply);
    assert.deepEqual(await request.send(open()), request.broken, "the connection drops in the middle of the reply");
    respond(() => new Response("<html>"));
    assert.deepEqual(await request.send(open()), request.malformed, "not JSON");
    respond(() => new Response(new Uint8Array(16_000_001)));
    assert.deepEqual(await request.send(open()), request.malformed, "larger than any real reply");
    respond(() => new Response("<html>", { status: 400 }));
    assert.deepEqual(await request.send(open()), request.refused, "refused with a page instead of a code");
    assert.deepEqual(await request.send(AbortSignal.abort()), request.cancelled, "cancelled");
    t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("Too late", "TimeoutError")));
    assert.deepEqual(await request.send(open()), request.timedOut, "timed out");
  });
}
