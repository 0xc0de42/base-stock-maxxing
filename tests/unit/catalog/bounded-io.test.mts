import assert from "node:assert/strict";
import { test } from "node:test";
import { readBounded } from "../../../backend/src/http/body.ts";
import { parseJson } from "../../../backend/src/decode.ts";
import { setBounded } from "../../../backend/src/boundedMap.ts";
import { requestedLaunchTokens } from "../../../backend/src/http/routes/assetLoad.ts";

const encoder = new TextEncoder();
const scope = { chainId: 8453, deploymentId: "base" };
const token = "0x" + "ab".repeat(20);

test("a bounded read accepts a body at its limit and stops reading past it", async () => {
  const body = new Response("1234").body;
  assert(body);
  const exact = await readBounded(body, 4);
  assert.equal(exact.kind === "ok" && exact.value.toString("utf8"), "1234");

  let pulls = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) { pulls++; controller.enqueue(encoder.encode("xxxx")); },
    cancel() { cancelled = true; },
  });
  const oversized = await readBounded(endless, 10);
  assert.deepEqual(oversized, { kind: "error", error: { code: "BODY_TOO_LARGE" } });
  assert.equal(cancelled, true);
  assert.ok(pulls <= 4, "reading stops once the limit is exceeded");
});

test("a bounded read counts string chunks in bytes", async () => {
  async function* chunks() { yield "é"; yield "é"; }
  assert.equal((await readBounded(chunks(), 3)).kind, "error");
  const fits = await readBounded(chunks(), 4);
  assert.equal(fits.kind === "ok" && fits.value.toString("utf8"), "éé");
});

test("malformed JSON is absence, not an exception", () => {
  assert.deepEqual(parseJson('{"a":1}'), { kind: "some", value: { a: 1 } });
  assert.deepEqual(parseJson("{"), { kind: "none" });
  assert.deepEqual(parseJson(""), { kind: "none" });
});

test("a bounded map evicts its oldest insertion only to admit a new key", () => {
  const map = new Map([["a", 1], ["b", 2]]);
  setBounded(map, "a", 10, 2);
  assert.deepEqual([...map], [["a", 10], ["b", 2]]);
  setBounded(map, "c", 3, 2);
  assert.deepEqual([...map], [["b", 2], ["c", 3]]);
});

test("loads name launch tokens only through a lookup or a Clanker address search", () => {
  const query = (search: string, sources: string[]) =>
    ({ scope, view: "picker", filters: { search, sources }, sort: "interleaved-discovery" });
  assert.deepEqual(requestedLaunchTokens({ version: 2, kind: "lookup", scope, addresses: [token] }), [token]);
  assert.deepEqual(requestedLaunchTokens({ version: 2, kind: "query", query: query(` ${token} `, ["clanker"]) }), [token]);
  assert.deepEqual(requestedLaunchTokens({ kind: "initial", query: query(token, ["clanker", "stocks"]) }), [token]);
  assert.deepEqual(requestedLaunchTokens({ version: 2, kind: "query", query: query(token, ["stocks"]) }), []);
  assert.deepEqual(requestedLaunchTokens({ version: 2, kind: "query", query: query("clank", ["clanker"]) }), []);
  assert.deepEqual(requestedLaunchTokens({ version: 2, kind: "bootstrap", scope }), []);
  assert.deepEqual(requestedLaunchTokens({ unrelated: true }), []);
});
