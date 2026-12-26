import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import test, { type TestContext } from "node:test";
import { err, none, ok, some } from "@fusion/catalog-contracts";
import { z } from "zod";
import { parseJson, readBytes } from "../../../packages/http/src/body.ts";
import { createHttpClient, type HttpRequest } from "../../../packages/http/src/client.ts";

const http = createHttpClient({ fetcher: fetch });
const schema = z.strictObject({ name: z.string() });

/** A real server, so that time limits, cancellation and dropped connections are the runtime's own. */
async function serve(t: TestContext, respond: RequestListener): Promise<HttpRequest> {
  const server = createServer(respond);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}/`, timeoutMs: 5_000, maxBytes: 1_000 };
}
function failure(result: Awaited<ReturnType<typeof http.send>>) {
  assert.equal(result.kind, "error");
  return result.error;
}

test("a reply that matches its schema is read, and the request's own options reach the fetcher", async () => {
  const calls: { url: string | URL; init: RequestInit }[] = [];
  const client = createHttpClient({ fetcher: async (url, init) => {
    calls.push({ url, init });
    return Response.json({ name: "Fusion" });
  } });
  const options = { method: "POST", headers: { accept: "application/json" }, body: "{}", credentials: "omit", redirect: "error", cache: "no-store" } as const;
  assert.deepEqual(await client.read({ url: "/path", timeoutMs: 1_000, maxBytes: 100, ...options }, schema), ok({ name: "Fusion" }));
  assert.equal(calls.length, 1);
  const { signal, ...sent } = calls[0].init;
  assert.equal(calls[0].url, "/path");
  assert.deepEqual(sent, options);
  assert(signal instanceof AbortSignal);
});

test("a request times out before the reply starts and in the middle of it", async (t) => {
  const silent = await serve(t, () => {});
  assert.deepEqual(await http.send({ ...silent, timeoutMs: 50 }), err({ code: "TIMEOUT", during: "request" }));

  // The deadline passes once the reply has started. A real one can pass before that when the machine is busy.
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const stalling = createHttpClient({ fetcher: async (url, init) => {
    const response = await fetch(url, init);
    setTimeout(() => deadline.abort(new DOMException("The deadline passed", "TimeoutError")), 20);
    return response;
  } });
  const stalled = await serve(t, (_request, response) => { response.write('{"name":'); });
  assert.deepEqual(await stalling.read({ ...stalled, timeoutMs: 200 }, schema), err({ code: "TIMEOUT", during: "body" }));
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[200]]);
});

test("the network fails before the reply starts and in the middle of it, and the cause is kept", async (t) => {
  const refused = await serve(t, (request) => { request.socket.destroy(); });
  const before = failure(await http.send(refused));
  assert(before.code === "NETWORK" && before.during === "request" && before.cause instanceof TypeError);
  const dropped = await serve(t, (_request, response) => {
    response.write('{"name":', () => response.destroy());
  });
  const middle = failure(await http.send(dropped));
  assert(middle.code === "NETWORK" && middle.during === "body" && middle.cause instanceof Error);
  const thrown = new Error("no token");
  const broken = createHttpClient({ fetcher: () => { throw thrown; } });
  assert.deepEqual(await broken.send(refused), err({ code: "NETWORK", during: "request", cause: thrown }));
});

test("a response is too large when it is over the limit, and the rest is not read", async (t) => {
  const exact = await serve(t, (_request, response) => { response.end("x".repeat(1_000)); });
  const whole = await http.send(exact);
  assert.equal(whole.kind, "ok");
  assert.equal(whole.value.bytes.byteLength, 1_000);
  assert.deepEqual(await http.send({ ...exact, maxBytes: 999 }), err({ code: "BODY_TOO_LARGE" }));
  assert.deepEqual(await http.read({ ...exact, maxBytes: 999 }, schema), err({ code: "BODY_TOO_LARGE" }));

  let chunks = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) { chunks++; controller.enqueue(new Uint8Array(100)); },
    cancel() { cancelled = true; },
  });
  assert.deepEqual(await readBytes(endless, 250), err({ code: "BODY_TOO_LARGE" }));
  assert(cancelled);
  assert(chunks <= 5, `${chunks} chunks were asked for`);
});

test("a response is not JSON, is empty, or is JSON of another shape", async () => {
  const request = { url: "/", timeoutMs: 1_000, maxBytes: 1_000 };
  for (const body of ["<html>", "", null, '{"name":1}', "null", new Uint8Array([0x22, 0xff, 0x22])]) {
    const client = createHttpClient({ fetcher: async () => new Response(body) });
    const result = await client.read(request, schema);
    assert.equal(result.kind, "error");
    assert(result.error.code === "INVALID_BODY" && result.error.cause instanceof Error, String(body));
  }
  assert.deepEqual(parseJson(new TextEncoder().encode('{"name":"Größe"}')), ok({ name: "Größe" }));
});

test("a request is cancelled before it is sent, while it waits and in the middle of the reply", async (t) => {
  let sent = 0;
  const waiting = await serve(t, () => { sent++; });
  assert.deepEqual(await http.send({ ...waiting, signal: AbortSignal.abort() }), err({ code: "CANCELLED" }));
  assert.equal(sent, 0);

  const early = new AbortController();
  const silent = await serve(t, () => { early.abort(); });
  assert.deepEqual(await http.send({ ...silent, signal: early.signal }), err({ code: "CANCELLED" }));

  const late = new AbortController();
  const stalled = createHttpClient({ fetcher: async (url, init) => {
    const response = await fetch(url, init);
    setTimeout(() => late.abort(), 20);
    return response;
  } });
  const partial = await serve(t, (_request, response) => { response.write("{"); });
  assert.deepEqual(await stalled.send({ ...partial, signal: late.signal }), err({ code: "CANCELLED" }));

  const last = new AbortController();
  const finished = createHttpClient({ fetcher: async () => { last.abort(); return Response.json({ name: "Fusion" }); } });
  assert.deepEqual(await finished.read({ ...partial, signal: last.signal }, schema), err({ code: "CANCELLED" }), "a complete reply nobody waits for");
});

test("the status is not ok: read gives the status and the retry time, send gives the body", async (t) => {
  t.mock.method(Date, "now", () => 1_000_000);
  const answer = (headers: Record<string, string>) =>
    createHttpClient({ fetcher: async () => Response.json({ code: "BUSY" }, { status: 503, headers }) });
  const request = { url: "/", timeoutMs: 1_000, maxBytes: 1_000 };
  const date = "Wed, 30 Dec 2026 10:00:00 GMT";
  for (const [header, retryAtMs] of [["5", some(1_005_000)], [date, some(Date.parse(date))], ["soon", none()]] as const)
    assert.deepEqual(await answer({ "retry-after": header }).read(request, schema), err({ code: "STATUS", status: 503, retryAtMs }));
  assert.deepEqual(await answer({}).read(request, schema), err({ code: "STATUS", status: 503, retryAtMs: none() }));
  const reply = await answer({}).send(request);
  assert.equal(reply.kind, "ok");
  assert.equal(reply.value.status, 503);
  assert.deepEqual(parseJson(reply.value.bytes), ok({ code: "BUSY" }));
});
