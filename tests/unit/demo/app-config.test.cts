import test from "node:test";
import assert from "node:assert/strict";
import { describeAppConfigError, networkCause, readAppConfig, waitingForIndex } from "../../../scripts/demo/batch/app-config";

const origin = new URL("https://fusion.jitterlabs.xyz");
const answer = (response: Response): typeof fetch => async () => response;
const failing = (error: unknown): typeof fetch => async () => { throw error; };

test("a redirect is reported with its status and without the redirect URL", async () => {
  const result = await readAppConfig(origin, answer(new Response(null, { status: 302,
    headers: { location: "https://login.example.com/?nonce=secret" } })));
  assert.deepEqual(result, { kind: "error", error: { code: "APP_CONFIG_REDIRECTED", status: 302 } });
  if (result.kind !== "error") return;
  assert.doesNotMatch(describeAppConfigError(origin, result.error), /nonce|login/);
});

test("a non-JSON answer keeps its status", async () => {
  assert.deepEqual(await readAppConfig(origin, answer(new Response("<html>", { status: 502 }))),
    { kind: "error", error: { code: "APP_CONFIG_NOT_JSON", status: 502 } });
});

test("a JSON answer is returned with its status, also when it is not OK", async () => {
  assert.ok(waitingForIndex({ ok: false, status: 503, body: {} }));
  assert.ok(waitingForIndex({ ok: true, status: 200, body: { configured: false } }));
  assert.equal(waitingForIndex({ ok: true, status: 200, body: { configured: true } }), false);
  assert.equal(waitingForIndex({ ok: false, status: 401, body: { configured: false } }), false);
  assert.deepEqual(await readAppConfig(origin, answer(Response.json({ configured: false }, { status: 503 }))),
    { kind: "ok", value: { ok: false, status: 503, body: { configured: false } } });
});

test("network failures name their innermost cause code", async () => {
  const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" });
  assert.deepEqual(await readAppConfig(origin, failing(new TypeError("fetch failed", { cause: refused }))),
    { kind: "error", error: { code: "APP_CONFIG_UNREACHABLE", cause: "ECONNREFUSED" } });
  assert.equal(networkCause(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })), "UNEXPECTED_REDIRECT");
  assert.equal(networkCause(new DOMException("timed out", "TimeoutError")), "TimeoutError");
  assert.equal(networkCause("text"), "UNKNOWN");
});
