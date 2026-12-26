import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { err, ok } from "@fusion/catalog-contracts";
import { resolveIndexIdentity } from "../../../frontend/src/fusion/index/identity.ts";
import type { IndexCreateInput } from "../../../frontend/src/fusion/index/types.ts";

const origin = "http://localhost:3000";
const stored = { uri: "http://127.0.0.1:3000/api/identity/" + "a".repeat(64) };
const metadata = JSON.stringify({ name: "Basket é", symbol: "BSK", description: "100% " + "text ".repeat(500) });
const input: IndexCreateInput = {
  name: "Basket é", symbol: "BSK", description: "", metadataURI: "data:application/json," + encodeURIComponent(metadata),
  budgetUsdc: "10", slippagePercent: "1", picks: [],
};

/** A page whose server gives this reply. Like the real fetch, it refuses a request whose signal has ended. */
function page(t: TestContext, reply: () => Response) {
  const window = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (window) Object.defineProperty(globalThis, "window", window);
    else Reflect.deleteProperty(globalThis, "window");
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: new URL(origin) } });
  return t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return reply();
  });
}

test("a long identity is stored once and the launch uses the stored address", async (t) => {
  const fetched = page(t, () => Response.json(stored));
  assert.deepEqual(await resolveIndexIdentity(input, 31337), ok({ ...input, metadataURI: stored.uri }));
  assert.equal(fetched.mock.callCount(), 1);
  const [url, init] = fetched.mock.calls[0].arguments;
  assert.equal(url, "/api/identity");
  assert.equal(init?.method, "POST");
  assert.deepEqual(init?.headers, { "content-type": "application/json" });
  assert.equal(init?.body, metadata);
  for (const option of ["credentials", "redirect", "cache", "mode"] as const) assert.equal(init?.[option], undefined, option);
});

test("an identity that can't or needn't be stored sends nothing", async (t) => {
  const fetched = page(t, () => Response.json(stored));
  const short = { ...input, metadataURI: "https://example.test/basket.json" };
  assert.deepEqual(await resolveIndexIdentity(short, 31337), ok(short));
  assert.deepEqual(await resolveIndexIdentity(input, 8453), err({
    code: "PUBLIC_NETWORK",
    message: "Publish this identity metadata to HTTPS or IPFS before launching on a public network.",
  }));
  assert.deepEqual(await resolveIndexIdentity({ ...input, metadataURI: "https://example.test/" + "a".repeat(2048) }, 31337),
    err({ code: "METADATA_TOO_LONG", message: "Metadata URL is too long." }));
  assert.equal(fetched.mock.callCount(), 0);
});

test("a failed upload stops the launch with the text the visitor sees, and is not sent again", async (t) => {
  const unusable = "Invalid metadata storage response.";
  const cases: [reason: string, reply: () => Response, code: string, message: string | RegExp][] = [
    ["offline", () => { throw new TypeError("Failed to fetch"); }, "UPLOAD_FAILED", "Failed to fetch"],
    ["a refusal with its own text", () => Response.json({ error: "Request is too large." }, { status: 400 }), "UPLOAD_REFUSED", "Request is too large."],
    ["a refusal that names an address", () => Response.json({ error: "No reply from http://10.0.0.1:8545/key" }, { status: 400 }), "UPLOAD_REFUSED",
      "No reply from [RPC endpoint]"],
    ["a refusal with only a code", () => Response.json({ code: "IDENTITY_UNAVAILABLE" }, { status: 503 }), "UPLOAD_REFUSED",
      "Unable to store identity metadata."],
    ["a refusal that is no object", () => Response.json(null, { status: 500 }), "INVALID_RESPONSE", unusable],
    ["not JSON", () => new Response("<html>"), "INVALID_RESPONSE", /^Unexpected token '<'/],
    ["a refusal that is not JSON", () => new Response("<html>", { status: 502 }), "INVALID_RESPONSE", /^Unexpected token '<'/],
    ["no object", () => Response.json("text"), "INVALID_RESPONSE", unusable],
    ["no address", () => Response.json({}), "INVALID_RESPONSE", "Invalid stored metadata URL."],
    ["another host", () => Response.json({ uri: stored.uri.replace("127.0.0.1", "elsewhere.test") }), "INVALID_RESPONSE",
      "Invalid stored metadata URL."],
    ["larger than any real answer", () => new Response(JSON.stringify(stored) + " ".repeat(64_000)), "INVALID_RESPONSE", unusable],
  ];
  let reply = cases[0][1];
  const fetched = page(t, () => reply());
  for (const [reason, next, code, message] of cases) {
    reply = next;
    const failed = await resolveIndexIdentity(input, 31337);
    assert(failed.kind === "error", reason);
    assert.equal(failed.error.code, code, reason);
    if (typeof message === "string") assert.equal(failed.error.message, message, reason);
    else assert.match(failed.error.message, message, reason);
  }
  assert.equal(fetched.mock.callCount(), cases.length);

  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("Too late", "TimeoutError")));
  assert.deepEqual(await resolveIndexIdentity(input, 31337),
    err({ code: "UPLOAD_FAILED", message: "Unable to store identity metadata." }), "timed out");
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[300_000]]);
});

test("an upload ends when the visitor leaves the review", async (t) => {
  const left = new AbortController();
  page(t, () => {
    left.abort();
    throw left.signal.reason;
  });
  const ended = await resolveIndexIdentity(input, 31337, left.signal);
  assert(ended.kind === "error");
  assert.equal(ended.error.code, "CANCELLED");
});
