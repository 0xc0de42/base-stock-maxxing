import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { err, ok } from "@fusion/catalog-contracts";
import { createIdentityRead } from "../../../frontend/src/fusion/index/server/identityRead.ts";
import { createIdentityUpload } from "../../../frontend/src/fusion/index/server/identityUpload.ts";
import { limitedJson } from "../../../frontend/src/fusion/live/server/http.ts";
import { createRpcProxy } from "../../../frontend/src/fusion/live/server/rpcProxy.ts";
import { localEnvironment, settingsFrom } from "../../helpers/frontend-settings.mts";

const origin = "http://localhost:3000";
const directory = await mkdtemp(path.join(tmpdir(), "request-body-"));
const identities = path.join(directory, "identities");
const settings = settingsFrom({
  ...localEnvironment,
  FUSION_DEPLOYMENT_FILE: path.join(directory, "deployment.json"),
  FUSION_IDENTITY_DIRECTORY: identities,
  PUBLIC_APP_ORIGIN: origin,
  FUSION_IDENTITY_ORIGIN: origin,
});
const identityLimit = 5 * 1024 * 1024;
const rpcLimit = 256 * 1024;
const json = { origin, "content-type": "application/json" };
const bytes = (text: string) => new TextEncoder().encode(text);

before(() => writeFile(path.join(directory, "deployment.json"), JSON.stringify({
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", deploymentBlock: 123,
  contracts: { factory: "0x" + "1".repeat(40), implementation: "0x" + "2".repeat(40), executor: "0x" + "3".repeat(40) },
})));
after(() => rm(directory, { recursive: true, force: true }));

/** A request whose body arrives in pieces and without a length. `state` tells how much was read and whether it was ended. */
function streamed(pieces: Uint8Array[], end: "close" | "break" = "close", headers: Record<string, string> = json) {
  const state = { read: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = pieces[state.read];
      if (piece) {
        state.read++;
        controller.enqueue(piece);
      } else if (end === "close") controller.close();
      else controller.error(new TypeError("The browser went away."));
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: "half" } = { method: "POST", headers, body, duplex: "half" };
  return { request: new Request(origin + "/api", init), state };
}

const plain = (body: BodyInit | null, headers: Record<string, string> = json) =>
  new Request(origin + "/api", { method: "POST", headers, body });

test("a request's JSON is read to the last byte of its limit, across pieces and with broken characters replaced", async () => {
  const largest = bytes(JSON.stringify("x".repeat(98)));
  assert.equal(largest.byteLength, 100);
  assert.deepEqual(await limitedJson(plain(largest), 100, origin), ok("x".repeat(98)));

  const euro = bytes('{"name":"€"}');
  const split = streamed([euro.slice(0, 10), euro.slice(10)]);
  assert.deepEqual(await limitedJson(split.request, 100, origin), ok({ name: "€" }));

  const broken = Buffer.concat([bytes('{"name":"'), Buffer.from([0xff]), bytes('"}')]);
  assert.deepEqual(await limitedJson(plain(broken), 100, origin), ok({ name: "\ufffd" }));
});

test("a request over its limit is refused, and the rest of its body is not read", async () => {
  const tooLarge = err({ code: "BODY_TOO_LARGE", message: "Request is too large." });
  assert.deepEqual(await limitedJson(plain(bytes(" ".repeat(101))), 100, origin), tooLarge);

  const announced = streamed([bytes("{}")], "close", { ...json, "content-length": "101" });
  assert.deepEqual(await limitedJson(announced.request, 100, origin), tooLarge);
  assert.deepEqual(announced.state, { read: 0, cancelled: false });

  const unannounced = streamed(Array.from({ length: 5 }, () => bytes(" ".repeat(60))));
  assert.deepEqual(await limitedJson(unannounced.request, 100, origin), tooLarge);
  assert.deepEqual(unannounced.state, { read: 2, cancelled: true });
});

test("a body that breaks off or is not JSON is refused with the error that says why", async () => {
  const broken = await limitedJson(streamed([bytes("{")], "break").request, 100, origin);
  assert(broken.kind === "error" && "cause" in broken.error && broken.error.cause instanceof TypeError);
  assert.deepEqual([broken.error.code, broken.error.cause.message], ["BODY_UNREADABLE", "The browser went away."]);
  const text = await limitedJson(plain("{"), 100, origin);
  assert(text.kind === "error" && "cause" in text.error && text.error.cause instanceof SyntaxError);
  assert.equal(text.error.code, "INVALID_JSON");
});

test("the site, the type and the size of a request are checked in this order before its body", async () => {
  const foreign = { origin: "https://unrelated.example", "content-type": "text/plain", "content-length": "101" };
  for (const [headers, code, message] of [
    [foreign, "CROSS_ORIGIN", "Cross-origin requests are not accepted."],
    [{ ...foreign, origin }, "WRONG_CONTENT_TYPE", "Expected application/json."],
    [{ ...foreign, ...json }, "BODY_TOO_LARGE", "Request is too large."],
  ] as const) {
    const { request, state } = streamed([bytes("{}")], "close", headers);
    assert.deepEqual(await limitedJson(request, 100, origin), err({ code, message }));
    assert.equal(state.read, 0);
  }
  assert.deepEqual(await limitedJson(plain(null), 100, origin),
    err({ code: "BODY_MISSING", message: "Request body is missing." }));
});

test("a refused identity upload answers 400 with its own text and stores nothing", async () => {
  const upload = createIdentityUpload(settings);
  const parseError = (text: string) => {
    try {
      JSON.parse(text);
    } catch (error) {
      if (error instanceof Error) return error.message;
    }
    return assert.fail("the text is JSON");
  };
  for (const [request, error] of [
    [plain("{}", { ...json, origin: "https://unrelated.example" }), "Cross-origin requests are not accepted."],
    [plain("{}", { origin, "content-type": "text/plain" }), "Expected application/json."],
    [plain(null), "Request body is missing."],
    [plain(" ".repeat(identityLimit + 1)), "Request is too large."],
    [streamed([bytes(" ".repeat(identityLimit)), bytes(" ")]).request, "Request is too large."],
    [streamed([bytes("{")], "break").request, "The browser went away."],
    [plain("{"), parseError("{")],
    [plain(""), parseError("")],
    [plain("{}"), "Invalid identity metadata."],
  ] as const) {
    const response = await upload(request);
    assert.equal(response.status, 400, error);
    assert.deepEqual(await response.json(), { error });
  }
  await assert.rejects(readdir(identities), { code: "ENOENT" });

  const document = JSON.stringify({ name: "Basket", symbol: "BSK", description: "Text" });
  assert.equal((await upload(plain(document.padEnd(identityLimit)))).status, 200);
  assert.equal((await readdir(identities)).length, 1);
});

test("with a file in place of the identity folder an upload answers 400 with the reason, and a read answers 404", async () => {
  const file = path.join(directory, "no-folder");
  await writeFile(file, "");
  const unusable = settingsFrom({
    ...localEnvironment, FUSION_DEPLOYMENT_FILE: path.join(directory, "deployment.json"), FUSION_IDENTITY_DIRECTORY: file,
    PUBLIC_APP_ORIGIN: origin, FUSION_IDENTITY_ORIGIN: origin,
  });
  const document = JSON.stringify({ name: "Basket", symbol: "BSK", description: "Text" });
  const upload = await createIdentityUpload(unusable)(plain(document));
  assert.equal(upload.status, 400);
  assert.match((await upload.json()).error, /^EEXIST: /);
  const hash = "a".repeat(64);
  const read = await createIdentityRead(unusable)(
    new Request(origin + "/api/identity/" + hash), { params: Promise.resolve({ hash }) });
  assert.equal(read.status, 404);
  assert.equal(await read.text(), "Metadata not found");
});

test("without a usable deployment an upload stores nothing and an RPC request never reaches the node", async (t) => {
  const sent = t.mock.method(globalThis, "fetch", async () => assert.fail("must not send"));
  const refused = path.join(directory, "refused.json");
  const folder = path.join(directory, "never-created");
  const undeployed = settingsFrom({
    ...localEnvironment, FUSION_DEPLOYMENT_FILE: refused, FUSION_IDENTITY_DIRECTORY: folder,
    PUBLIC_APP_ORIGIN: origin, FUSION_IDENTITY_ORIGIN: origin,
  });
  const document = JSON.stringify({ name: "Basket", symbol: "BSK", description: "Text" });
  const call = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "eth_chainId", params: [] });
  for (const [content, error] of [
    [undefined, "Configured deployment file is unavailable."],
    [{ issuanceModel: "deposit", contracts: {} }, "Unsupported index deployment."],
  ] as const) {
    if (content) await writeFile(refused, JSON.stringify(content));
    const upload = await createIdentityUpload(undeployed)(plain(document));
    assert.equal(upload.status, 400);
    assert.deepEqual(await upload.json(), { error });
    const read = await createRpcProxy(undeployed)(plain(call));
    assert.equal(read.status, 502);
    assert.deepEqual(await read.json(), { code: "RPC_UNAVAILABLE", error: "RPC provider temporarily unavailable." });
  }
  await assert.rejects(readdir(folder), { code: "ENOENT" });
  assert.equal(sent.mock.callCount(), 0);
});

test("an RPC request whose body can't be read answers 400 and never reaches the node", async (t) => {
  const call = { jsonrpc: "2.0", id: 0, method: "eth_chainId", params: [] };
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json({ jsonrpc: "2.0", id: 0, result: "0x7a69" }));
  const proxy = createRpcProxy(settings);
  const body = JSON.stringify(call);
  for (const request of [
    plain(body, { origin, "content-type": "text/plain" }),
    plain(null),
    plain(""),
    plain(body.padEnd(rpcLimit + 1)),
    streamed([bytes(body.padEnd(rpcLimit)), bytes(" ")]).request,
    streamed([bytes(body)], "break").request,
  ]) {
    const response = await proxy(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: "INVALID_REQUEST", error: "Invalid read-only RPC request." });
  }
  assert.equal(sent.mock.callCount(), 0);

  assert.equal((await proxy(plain(body.padEnd(rpcLimit)))).status, 200);
  assert.equal(sent.mock.callCount(), 1);
});
