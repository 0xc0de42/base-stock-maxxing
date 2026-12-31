import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { routeRequestSchema, routeStatusSchema } from "@fusion/catalog-contracts";
import { createVaultRoute } from "../../../frontend/src/fusion/index/server/vaultRoute.ts";
import { createIdentityRead } from "../../../frontend/src/fusion/index/server/identityRead.ts";
import { createIdentityUpload } from "../../../frontend/src/fusion/index/server/identityUpload.ts";
import { createApprovalRemoval } from "../../../frontend/src/fusion/live/server/approvalRemoval.ts";
import { publicRuntime } from "../../../packages/fusion-read/src/publicRuntime.ts";
import { settingsFrom, splitEnvironment, stageCredential, stageEnvironment } from "../../helpers/frontend-settings.mts";

const address = (byte: string) => "0x" + byte.repeat(20);
const hash = "a".repeat(64);
const txHash = "0x" + "ab".repeat(32);
const devOrigin = String(splitEnvironment.PUBLIC_APP_ORIGIN);
const stageOrigin = String(stageEnvironment.PUBLIC_APP_ORIGIN);
const identity = { name: "Basket", symbol: "BSK", description: "Text" };
const stored = { uri: devOrigin + "/api/identity/" + hash };
const proof = {
  status: "removed", mode: "operator", poolBefore: 1, poolAfter: 0, hash: txHash, sender: address("11"), nonce: 24,
  chainId: 31337, target: address("22"), dataHash: "0x" + "cd".repeat(32), deploymentBlock: 2,
  deploymentHash: "0x" + "ef".repeat(32), blockNumber: 3, blockHash: "0x" + "12".repeat(32), nextNonce: 23,
};
const runtime = publicRuntime({ chainId: 8453, blockNumber: 1, blockHash: "0x" + "ab".repeat(32) }, {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 2,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  contracts: { factory: address("11"), implementation: address("22"), executor: address("33") },
});
assert(runtime.kind === "ok");

const cookies = { cookie: "session=private", authorization: "Bearer private" };
const read = (signal?: AbortSignal) =>
  createIdentityRead(settingsFrom(splitEnvironment))(
    new Request(devOrigin + "/api/identity/" + hash, { headers: cookies, signal }), { params: Promise.resolve({ hash }) });
const upload = (signal?: AbortSignal) =>
  createIdentityUpload(settingsFrom(splitEnvironment))(new Request(devOrigin + "/api/identity", {
    method: "POST", headers: { ...cookies, origin: devOrigin, "content-type": "application/json" },
    body: JSON.stringify(identity), signal,
  }));
const removal = (signal?: AbortSignal) =>
  createApprovalRemoval(settingsFrom(stageEnvironment))(new Request(
    stageOrigin + "/api/local-approval-repair?hash=" + txHash, { headers: { ...cookies, "sec-fetch-site": "same-origin" }, signal }));

/** Stands in for Fusion. The runtime, which an upload asks for first, is always there and is not recorded. */
function fusion(t: TestContext) {
  const state = {
    sent: new Array<{ url: string; init: RequestInit }>(),
    reply: (): Response => assert.fail("no reply was set"),
  };
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit = {}) => {
    if (String(url).endsWith("/api/v1/runtime")) return Response.json(runtime.kind === "ok" && runtime.value);
    state.sent.push({ url: String(url), init });
    init.signal?.throwIfAborted();
    return state.reply();
  });
  return state;
}
/** Fusion's time limit has passed. The runtime, which an upload reads first, still arrives in time. */
function expire(t: TestContext, before: number) {
  let calls = 0;
  t.mock.method(AbortSignal, "timeout", () =>
    calls++ < before ? new AbortController().signal : AbortSignal.abort(new DOMException("Too late", "TimeoutError")));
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
function assertPrivate(init: RequestInit, token: string) {
  const headers = new Headers(init.headers);
  assert.deepEqual([headers.get("cookie"), headers.get("authorization")], [null, "Bearer " + token]);
  assert.deepEqual([init.credentials, init.redirect, init.cache], ["omit", "error", "no-store"]);
}
const offline = () => { throw new TypeError("fetch failed"); };

test("identity read: Fusion is asked once for at most 25 seconds, and its text is passed on as it is", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout");
  const service = fusion(t);
  const text = '{ "name":"B\\u00e4sket", "name":"Bäsket" }';
  service.reply = () => new Response(text, { headers: { "x-internal": "1" } });
  const response = await read();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), text);
  assert.deepEqual([...response.headers], [["content-type", "application/json"], ["x-content-type-options", "nosniff"]]);
  assert.deepEqual(service.sent.map(({ url }) => url), [splitEnvironment.BACKEND_URL + "/api/v1/identity/" + hash]);
  assert.equal(service.sent[0].init.method ?? "GET", "GET");
  assertPrivate(service.sent[0].init, String(splitEnvironment.BACKEND_SERVICE_TOKEN));
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[25_000]]);
});

test("identity read: a refusal keeps its status without its text, and no answer is 503", async (t) => {
  const service = fusion(t);
  for (const status of [401, 404, 429, 502, 503]) {
    service.reply = () => Response.json({ code: "PRIVATE" }, { status });
    const response = await read();
    assert.equal(response.status, status);
    assert.equal(await response.text(), "");
    assert.equal(response.headers.get("content-type"), "application/json");
  }
  service.reply = offline;
  const assertUnavailable = async (response: Response) => {
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "");
    assert.deepEqual([...response.headers], []);
  };
  await assertUnavailable(await read());
  await assertUnavailable(await read(AbortSignal.abort()));
  expire(t, 0);
  await assertUnavailable(await read());
});

test("identity upload: the document is sent once with the app's origin, and only its address comes back", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout");
  const service = fusion(t);
  service.reply = () => Response.json({ ...stored, internal: "private" });
  const response = await upload();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), stored);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(service.sent.map(({ url }) => url), [splitEnvironment.BACKEND_URL + "/api/v1/identity"]);
  const { init } = service.sent[0];
  assert.equal(init.method, "POST");
  assert.equal(init.body, JSON.stringify(identity));
  const headers = new Headers(init.headers);
  assert.deepEqual([headers.get("origin"), headers.get("content-type")], [devOrigin, "application/json"]);
  assertPrivate(init, String(splitEnvironment.BACKEND_SERVICE_TOKEN));
  // The first is the read of the runtime.
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[25_000], [25_000]]);
});

test("identity upload: every failure of Fusion keeps its own status and code, and nothing is sent twice", async (t) => {
  const service = fusion(t);
  const failed = async (status: number, code: string, message: string, signal?: AbortSignal) => {
    service.sent.length = 0;
    const response = await upload(signal);
    assert.equal(response.status, status, message);
    assert.deepEqual(await response.json(), { code }, message);
    assert.equal(service.sent.length, 1, message);
  };
  for (const status of [400, 413, 429, 503, 507]) {
    service.reply = () => Response.json({ code: "PRIVATE" }, { status });
    await failed(status, "IDENTITY_UNAVAILABLE", "status " + status);
  }
  service.reply = () => brokenReply(507);
  await failed(507, "IDENTITY_UNAVAILABLE", "a refusal whose text breaks off");
  service.reply = () => new Response(null, { status: 304 });
  await failed(503, "IDENTITY_UNAVAILABLE", "a status that is no refusal");
  for (const body of [null, "text", {}, { uri: 1 }, { uri: "https://other.example" + "/api/identity/" + hash }, { uri: stored.uri + "0" }]) {
    service.reply = () => Response.json(body);
    await failed(502, "INVALID_RESPONSE", JSON.stringify(body));
  }
  for (const [message, reply] of [
    ["offline", offline],
    ["the connection drops in the middle of the reply", () => brokenReply()],
    ["not JSON", () => new Response("<html>")],
    ["no body", () => new Response(null)],
  ] as const) {
    service.reply = reply;
    await failed(503, "IDENTITY_UNAVAILABLE", message);
  }
  const left = new AbortController();
  service.reply = () => { left.abort(); throw new DOMException("Left", "AbortError"); };
  await failed(503, "IDENTITY_UNAVAILABLE", "the visitor left", left.signal);
  service.reply = () => Response.json(stored);
  expire(t, 1);
  await failed(503, "IDENTITY_UNAVAILABLE", "timed out");
});

test("approval proof: Fusion is asked once for at most 14 seconds, with the release's credential", async (t) => {
  const token = stageCredential(t);
  const timeout = t.mock.method(AbortSignal, "timeout");
  const service = fusion(t);
  service.reply = () => Response.json(proof);
  const response = await removal();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), proof);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(service.sent.map(({ url }) => url), [stageEnvironment.BACKEND_URL + "/api/v1/approval-removal/" + txHash]);
  assert.equal(service.sent[0].init.method, "GET");
  assertPrivate(service.sent[0].init, token);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[14_000]]);
});

test("approval proof: nothing but the proof of this approval releases it", async (t) => {
  stageCredential(t);
  const service = fusion(t);
  const refused = async (status: number, message: string) => {
    const response = await removal();
    assert.equal(response.status, status, message);
    assert.equal(await response.text(), "", message);
  };
  for (const [status, expected] of [[404, 404], [401, 409], [409, 409], [429, 409], [503, 409]]) {
    service.reply = () => Response.json(proof, { status });
    await refused(expected, "status " + status);
  }
  for (const body of [null, {}, { ...proof, mode: "hash" }, { ...proof, poolAfter: 1 }, { ...proof, hash: "0x" + "ac".repeat(32) }]) {
    service.reply = () => Response.json(body);
    await refused(409, JSON.stringify(body));
  }
  for (const [message, reply] of [
    ["offline", offline],
    ["the connection drops in the middle of the reply", () => brokenReply()],
    ["not JSON", () => new Response("<html>")],
    ["no body", () => new Response(null)],
  ] as const) {
    service.reply = reply;
    await refused(503, message);
  }
  service.reply = () => Response.json(proof);
  expire(t, 0);
  await refused(503, "timed out");
});

test("a reply over the route's size limit is refused, and the largest one is read to the last byte", async (t) => {
  stageCredential(t);
  const service = fusion(t);
  for (const [call, body, limit] of [[read, identity, 8_000_000], [upload, stored, 16_384], [removal, proof, 16_384]] as const) {
    service.reply = () => new Response(JSON.stringify(body).padEnd(limit));
    const largest = await call();
    assert.equal(largest.status, 200);
    assert.deepEqual(await largest.json(), body);
    service.reply = () => new Response(JSON.stringify(body).padEnd(limit + 1));
    assert.equal((await call()).status, 503);
  }
});

test("identity read: a document that breaks off is 503 instead of half a document", async (t) => {
  const service = fusion(t);
  service.reply = () => brokenReply();
  const response = await read();
  assert.equal(response.status, 503);
  assert.equal(await response.text(), "");
});

test("without a credential for the active release nothing is sent", async (t) => {
  const service = fusion(t);
  const register = createVaultRoute("route-register", settingsFrom(stageEnvironment));
  const send = () => register(assetPost(selection, { origin: stageOrigin }));
  assert.equal((await removal()).status, 409);
  assert.deepEqual(await (await send()).json(), { status: "retry", reason: "RPC_FAILURE" });
  // A credential left by an earlier release is as good as none.
  stageCredential(t);
  const stale = createApprovalRemoval(settingsFrom({ ...stageEnvironment, FUSION_RELEASE: `${"f".repeat(40)}-9-1` }));
  assert.equal((await stale(new Request(stageOrigin + "/api/local-approval-repair?hash=" + txHash,
    { headers: { "sec-fetch-site": "same-origin" } }))).status, 409);
  assert.deepEqual(service.sent, []);
});

const selection = { chainId: 31337, factory: address("11"), executor: address("22"), token: address("33") };
const required = { status: "registration_required" };
const assetPost = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://internal-host/assets", {
    method: "POST", headers: { ...cookies, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });

test("automatic checks reject the legacy shape and send a marker a legacy write handler cannot accept", async t => {
  const service = fusion(t);
  service.reply = () => Response.json(required);
  const check = createVaultRoute("route-check", settingsFrom(splitEnvironment));
  for (const value of [selection, { ...selection, readOnly: false }, { ...selection, readOnly: true, path: [] }])
    assert.equal((await check(assetPost(value))).status, 400);
  const read = { ...selection, readOnly: true };
  assert.equal((await check(assetPost(read, { origin: "https://other.example" }))).status, 403);
  assert.equal(service.sent.length, 0);
  assert.deepEqual(await (await check(assetPost(read))).json(), required);
  assert.equal(service.sent.length, 1);
  const { url, init } = service.sent[0];
  assert.equal(url, splitEnvironment.BACKEND_URL + "/api/v1/assets/route-check");
  const sent: unknown = JSON.parse(String(init.body));
  assert.deepEqual(sent, read);
  assert.equal(routeRequestSchema.safeParse(sent).success, false);
  assert.equal(routeStatusSchema.safeParse({ ...required, block: 1, hash: txHash }).success, false);
  assertPrivate(init, String(splitEnvironment.BACKEND_SERVICE_TOKEN));
});

test("only same-origin registrations with strict identities are forwarded to authenticated Fusion", async t => {
  const service = fusion(t);
  const stageToken = stageCredential(t);
  const demo: typeof splitEnvironment = { ...splitEnvironment, APP_ENV: "demo", APP_HOST: "127.0.0.1", BACKEND_URL: "http://127.0.0.1:3001" };
  service.reply = () => Response.json({ status: "retry", reason: "INDEXING" });
  for (const env of [splitEnvironment, demo, stageEnvironment]) {
    const origin = String(env.PUBLIC_APP_ORIGIN);
    const register = createVaultRoute("route-register", settingsFrom(env));
    const before = service.sent.length;
    const invalidOrigins: Record<string, string>[] = [
      {}, { origin: "https://other.example" }, { origin, "sec-fetch-site": "cross-site" },
      { "x-forwarded-host": new URL(origin).host, host: new URL(origin).host },
    ];
    for (const headers of invalidOrigins)
      assert.equal((await register(assetPost(selection, headers))).status, 403);
    for (const extra of [
      { signer: 16 }, { calldata: "0x01" }, { route: [] }, { readOnly: true },
      { chainId: 8453 }, { token: address("00") }, { url: "https://node.invalid" },
    ]) assert.equal((await register(assetPost({ ...selection, ...extra }, { origin }))).status, 400);
    assert.equal(service.sent.length, before);
    const response = await register(assetPost(selection, { origin }));
    assert.deepEqual(await response.json(), { status: "retry", reason: "INDEXING" });
    assert.equal(service.sent.length, before + 1);
    const { url, init } = service.sent[before];
    assert.equal(url, env.BACKEND_URL + "/api/v1/assets/route-register");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(String(init.body)), selection);
    assert.equal(new Headers(init.headers).get("origin"), origin);
    assertPrivate(init, env === stageEnvironment ? stageToken : String(splitEnvironment.BACKEND_SERVICE_TOKEN));
  }
});

test("registration never retries or asserts no submission after a lost reply", async t => {
  const service = fusion(t);
  const register = createVaultRoute("route-register", settingsFrom(splitEnvironment));
  const send = () => register(assetPost(selection, { origin: devOrigin }));
  service.reply = () => new Response(null, { status: 404 });
  assert.deepEqual(await (await send()).json(), { status: "unavailable", reason: "REGISTRATION_DISABLED" });
  for (const reply of [offline, () => brokenReply(), () => Response.json({ status: "ready" }),
    () => new Response(null, { status: 429 }), () => new Response(null, { status: 503 })]) {
    service.reply = reply;
    const before = service.sent.length;
    assert.deepEqual(await (await send()).json(), { status: "retry", reason: "RPC_FAILURE" });
    assert.equal(service.sent.length, before + 1);
  }
});
