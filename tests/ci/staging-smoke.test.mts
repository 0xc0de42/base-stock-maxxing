/** The HTTP half of the release smoke with a mocked fetch. Nothing here reaches staging. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { probeStagingHttp, temporaryApiResponse, verifyAfterReplay, stagingChain, stagingConfiguration, stagingHealth } from "../../scripts/ci/staging-smoke.mjs";

const ORIGIN = "https://stage.example.com", WALLET = "https://rpc-stage.example.com/";
const configured = { configured: true, manifest: { chainId: 31337 }, localWalletRpc: "https://rpc-stage.example.com" };
const chain = { jsonrpc: "2.0", id: 1, result: "0x7a69" };

function answers(context: TestContext, replies: Record<string, () => Response>) {
  const requests: Array<{ url: string; headers: string[] }> = [];
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    requests.push({ url, headers: [...new Headers(init?.headers).keys()].sort() });
    return replies[url]?.() ?? new Response("private upstream detail", { status: 502 });
  });
  return requests;
}
const serving = (): Record<string, () => Response> => ({
  [`${ORIGIN}/api/config`]: () => Response.json(configured),
  [`${ORIGIN}/api/v1/health`]: () => Response.json({ status: "ok", catalogProtocolVersion: 1 }),
  [`${ORIGIN}/api/rpc`]: () => Response.json(chain),
  [WALLET]: () => Response.json(chain),
});

test("readiness rejects missing configuration, HTTP wallet URLs, wrong chains and JSON-RPC errors", () => {
  assert.deepEqual(stagingConfiguration(configured), { kind: "ok", value: { walletRpcUrl: WALLET } });
  for (const changed of [{ configured: false }, { manifest: { chainId: 8453 } }, { localWalletRpc: undefined },
    { localWalletRpc: "http://203.0.113.1:8545" }, { localWalletRpc: "https://rpc-stage.example.com/?key=private" }])
    assert.equal(stagingConfiguration({ ...configured, ...changed }).kind, "error");
  assert.equal(stagingHealth({ status: "ok", catalogProtocolVersion: 1 }).kind, "ok");
  assert.equal(stagingHealth({ status: "unavailable", code: "FORK_UNAVAILABLE" }).kind, "error");
  assert.equal(stagingChain(chain).kind, "ok");
  assert.equal(stagingChain({ ...chain, result: "0x2105" }).kind, "error");
  assert.equal(stagingChain({ jsonrpc: "2.0", id: 1, error: { code: -32603 } }).kind, "error");
});

test("the HTTP smoke covers the application, its private API, both chain routes and sends no credential", async context => {
  const requests = answers(context, serving());
  assert.deepEqual(await probeStagingHttp(ORIGIN), { kind: "ok", value: undefined });
  assert.deepEqual(requests.map(request => request.url), [`${ORIGIN}/api/config`, `${ORIGIN}/api/v1/health`, `${ORIGIN}/api/rpc`, WALLET]);
  for (const { headers } of requests) assert.deepEqual(headers.filter(name => name !== "accept" && name !== "content-type"), []);
});

for (const [stage, url] of [["http-config", `${ORIGIN}/api/config`], ["http-health", `${ORIGIN}/api/v1/health`],
  ["http-rpc", `${ORIGIN}/api/rpc`], ["http-wallet-rpc", WALLET]] as const) {
  test(`a failure at ${stage} names the component and status without the response body`, async context => {
    const { [url]: _failed, ...replies } = serving();
    answers(context, replies);
    const result = await probeStagingHttp(ORIGIN);
    assert.deepEqual(result, { kind: "error", error: { code: "STAGING_HTTP_FAILED", status: 502, stage } });
    assert.equal(JSON.stringify(result).includes("private upstream detail"), false);
  });
}

test("only a stale load or a temporary API gateway failure can delay a browser verdict", () => {
  assert.equal(temporaryApiResponse("/api/v1/load", 409), true);
  assert.equal(temporaryApiResponse("/api/rpc", 502), true);
  for (const code of [401, 403, 404, 409, 500]) assert.equal(temporaryApiResponse("/api/rpc", code), false);
  assert.equal(temporaryApiResponse("/_next/chunk.js", 503), false);
});

test("the full release check must succeed within four attempts and never retries a wrong chain", async () => {
  const pending = { kind: "error", error: { code: "STAGING_API_PENDING", stage: "browser-runtime", status: 502 } } as const;
  const wrong = { kind: "error", error: { code: "STAGING_CHAIN_MISMATCH", stage: "http-rpc" } } as const;
  const ready = { kind: "ok", value: undefined } as const;
  const waits: number[] = [];
  const wait = async (ms: number) => { waits.push(ms); };
  assert.deepEqual(await verifyAfterReplay(async () => waits.length ? ready : pending, wait), ready);
  assert.deepEqual(waits, [10000]);
  waits.length = 0;
  assert.deepEqual(await verifyAfterReplay(async () => wrong, wait), wrong);
  assert.deepEqual(waits, []);
  assert.deepEqual(await verifyAfterReplay(async () => pending, wait), pending);
  assert.deepEqual(waits, [10000, 20000, 30000]);
});
