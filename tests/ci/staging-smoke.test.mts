/** The release smoke with a mocked fetch and, for the browser half, a loopback server. Nothing here reaches staging. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { chromium, type Browser } from "@playwright/test";
import { browserOperation, probeBrowser, probeStagingHttp, temporaryApiResponse, verifyAfterReplay, stagingChain, stagingConfiguration, stagingHealth } from "../../scripts/ci/staging-smoke.mjs";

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

test("browser failures identify known reads without disclosing parameters or arbitrary names", () => {
  assert.equal(browserOperation("/api/rpc", '{"method":"eth_getBlockByNumber","params":["private"]}'), "eth_getBlockByNumber");
  assert.equal(browserOperation("/api/v1/load", '{"kind":"bootstrap","scope":"private"}'), "bootstrap");
  assert.equal(browserOperation("/api/v1/load", '{"kind":"private"}'), "load");
  assert.equal(browserOperation("/api/rpc", "invalid"), "rpc");
  assert.equal(browserOperation("/api/rpc", '[{"method":"private"}]'), "rpc-batch");
});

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

/** Reads another route first, then the configuration, reports what it read and shows the navigation. */
const PAGE = `<!doctype html><div data-fusion-root></div><script type="module">
  const send = window.fetch;
  await (await send("/api/other")).text();
  const answer = await send("/api/config", { cache: "no-store", headers: { "x-probe": "kept" } });
  await send("/read", { method: "POST", body: await answer.text() });
  document.querySelector("[data-fusion-root]").innerHTML = "<nav>Markets</nav>";
</script>`;

async function serveApplication(context: TestContext, config: string, other: string) {
  const configRequests: unknown[] = [], read: string[] = [];
  const server = createServer(async (request, response) => {
    const json = { "content-type": "application/json" };
    if (request.url === "/") response.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    else if (request.url === "/api/other") response.writeHead(200, json).end(other);
    else if (request.url === "/api/config") {
      configRequests.push(request.headers["x-probe"]);
      response.writeHead(200, json).end(config);
    } else {
      if (request.url === "/read") read.push(Buffer.concat(await request.toArray()).toString());
      response.writeHead(204).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => { server.close(); server.closeAllConnections(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, configRequests, read };
}

/** DevTools loses every response body here, as it does for the configuration on staging. */
function loseResponseBodies(context: TestContext, browser: Browser): void {
  const newContext = browser.newContext.bind(browser);
  context.mock.method(browser, "newContext", async (options: Parameters<Browser["newContext"]>[0]) => {
    const opened = await newContext(options);
    opened.on("response", response => { response.body = async () => { throw new Error("net::ERR_ABORTED"); }; });
    return opened;
  });
}

test("the browser smoke checks the configuration body that the application reads", async context => {
  let browser: Browser;
  try { browser = await chromium.launch({ headless: true }); } catch (error) {
    if (!String(error).includes("Executable doesn't exist")) throw error;
    context.skip("Playwright's Chromium is not installed");
    return;
  }
  context.after(() => browser.close());
  loseResponseBodies(context, browser);
  const viewport = { name: "desktop", width: 1440, height: 900 } as const;
  const valid = JSON.stringify(configured);
  const wrongChain = JSON.stringify({ ...configured, manifest: { chainId: 8453 } });

  const application = await serveApplication(context, valid, wrongChain);
  assert.deepEqual(await probeBrowser(browser, application.origin, viewport), { kind: "ok", value: undefined });
  assert.deepEqual(application.configRequests, ["kept"]);
  assert.deepEqual(application.read, [valid]);

  // The other route answers with a valid configuration, which must not stand in for the real one.
  for (const [config, code] of [[wrongChain, "STAGING_CONFIGURATION_INVALID"], ["{}", "STAGING_CONFIGURATION_INVALID"],
    ["not json", "STAGING_BROWSER_PROBE_FAILED"]] as const) {
    const { origin, configRequests } = await serveApplication(context, config, valid);
    const result = await probeBrowser(browser, origin, viewport);
    assert.equal(result.kind, "error");
    if (result.kind === "error") assert.deepEqual([result.error.stage, result.error.code], ["browser-config", code]);
    assert.deepEqual(configRequests, ["kept"]);
  }
});
