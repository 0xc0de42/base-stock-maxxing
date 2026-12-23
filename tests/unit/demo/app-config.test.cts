import test from "node:test";
import assert from "node:assert/strict";
import { describeAppConfigError, networkCause, readAppConfig } from "../../../scripts/demo/batch/app-config";

const origin = new URL("https://fusion-stg.vercel.app");
const answer = (response: Response): typeof fetch => async () => response;
const failing = (error: unknown): typeof fetch => async () => { throw error; };

test("a redirect to the Vercel login is reported as deployment protection, without the redirect URL", async () => {
  const result = await readAppConfig(origin, answer(new Response(null, { status: 302,
    headers: { location: "https://vercel.com/sso-api?url=https%3A%2F%2Ffusion-stg.vercel.app%2Fapi%2Fconfig&nonce=secret" } })));
  assert.deepEqual(result, { kind: "error", error: { code: "APP_CONFIG_REDIRECTED", status: 302, target: "vercel-sso" } });
  if (result.kind !== "error") return;
  const message = describeAppConfigError(origin, result.error);
  assert.match(message, /deployment protection/);
  assert.doesNotMatch(message, /nonce|sso-api/);
});

test("other redirects and non-JSON answers keep their status", async () => {
  assert.deepEqual(await readAppConfig(origin, answer(new Response(null, { status: 308, headers: { location: "/api/config/" } }))),
    { kind: "error", error: { code: "APP_CONFIG_REDIRECTED", status: 308, target: "other" } });
  assert.deepEqual(await readAppConfig(origin, answer(new Response("<html>", { status: 502 }))),
    { kind: "error", error: { code: "APP_CONFIG_NOT_JSON", status: 502 } });
});

test("a JSON answer is returned with its status, also when it is not OK", async () => {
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
