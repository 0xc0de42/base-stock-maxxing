import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadAppConfiguration } from "../../../frontend/src/fusion/shell/appConfiguration.ts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const manifest = {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, deploymentBlock: 34,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  contracts: { factory: address(8), implementation: address(9), executor: address(16) },
};
const served = { configured: true, venue: "index", manifest, localWalletRpc: "http://127.0.0.1:8545" };

/** A server that gives this reply. Like the real fetch, it refuses a request whose signal has ended. */
const server = (t: TestContext, reply: () => Response) =>
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return reply();
  });
const load = () => loadAppConfiguration(new AbortController().signal);

test("the page asks its own server once for the deployment, uncached and for at most 20 seconds", async (t) => {
  const fetched = server(t, () => Response.json(served));
  const timeout = t.mock.method(AbortSignal, "timeout");
  const loaded = await load();
  assert(loaded.kind === "ok");
  assert.deepEqual(JSON.parse(JSON.stringify(loaded.value)), { manifest, localWalletRpc: served.localWalletRpc });
  assert.equal(fetched.mock.callCount(), 1);
  const [url, init] = fetched.mock.calls[0].arguments;
  assert.equal(url, "/api/config");
  assert.equal(init?.method ?? "GET", "GET");
  assert.equal(init?.cache, "no-store");
  for (const option of ["mode", "credentials", "redirect", "headers"] as const) assert.equal(init?.[option], undefined, option);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[20_000]]);
});

test("without a usable answer the page doesn't start, and the log gets the reason", async (t) => {
  const unavailable = (message: string) => ({ code: "CONFIG_UNAVAILABLE", message });
  const refused = unavailable("Unable to load deployment configuration.");
  const failures: [name: string, reply: () => Response, error: object][] = [
    ["offline", () => { throw new TypeError("Failed to fetch"); }, unavailable("Failed to fetch")],
    ["an address in the reason", () => { throw new TypeError("No answer from https://rpc.example.test/key"); },
      unavailable("No answer from [RPC endpoint]")],
    ["a 503 with a deployment", () => Response.json(served, { status: 503 }), refused],
    ["a 404", () => new Response("Not found", { status: 404 }), refused],
    ["not JSON", () => new Response("<html>"), unavailable(`Unexpected token '<', "<html>" is not valid JSON`)],
    ["larger than any real deployment", () => new Response(JSON.stringify(served) + " ".repeat(2_000_000)),
      unavailable("The deployment configuration is too large.")],
    ["not configured", () => Response.json({ configured: false, message: "Runtime unavailable" }),
      { code: "NOT_CONFIGURED", message: "Runtime unavailable" }],
    ["incomplete", () => Response.json({ ...served, manifest: { ...manifest, contracts: {} } }),
      { code: "INVALID_DEPLOYMENT", message: "Missing deployment address." }],
  ];
  let reply = failures[0][1];
  const fetched = server(t, () => reply());
  for (const [name, next, error] of failures) {
    reply = next;
    assert.deepEqual(await load(), { kind: "error", error }, name);
  }
  assert.equal(fetched.mock.callCount(), failures.length, "each failure is asked about once");
});

test("a server that doesn't answer in time doesn't start the page", async (t) => {
  server(t, () => Response.json(served));
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("Too late", "TimeoutError")));
  assert.deepEqual(await load(), { kind: "error",
    error: { code: "CONFIG_UNAVAILABLE", message: "The deployment configuration took too long to load." } });
});

test("a visitor who leaves or tries again ends the request, and its answer is not used", async (t) => {
  const visit = new AbortController();
  const fetched = t.mock.method(globalThis, "fetch", (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))));
  const loading = loadAppConfiguration(visit.signal);
  visit.abort();
  assert.equal((await loading).kind, "error");
  assert.equal(fetched.mock.callCount(), 1);
});
