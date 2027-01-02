/** Read-only smoke of the public staging application over HTTP and in a browser. The release coordinator runs it
 * before a release commits. Diagnostics name a stage, a status and counts, never a response body. */
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";

export type SmokeStage = "http-config" | "http-health" | "http-rpc" | "http-wallet-rpc" | "browser-launch" | "browser-context"
  | "browser-navigation" | "browser-config" | "browser-hydration" | "browser-runtime" | "browser-close";
type BrowserCounts = { failedRequests: number; failedResponses: number; pageErrors: number; consoleErrors: number };
type Viewport = { name: "desktop" | "mobile"; width: number; height: number };
type CheckError = { code: string; status?: number; operation?: string };
export type SmokeError = CheckError & { stage: SmokeStage; viewport?: Viewport["name"]; counts?: BrowserCounts };

const VIEWPORTS: readonly Viewport[] = [{ name: "desktop", width: 1440, height: 900 }, { name: "mobile", width: 390, height: 844 }];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const atStage = (error: CheckError, stage: SmokeStage): Result<never, SmokeError> => err({ ...error, stage });

export function stagingConfiguration(value: unknown): Result<{ walletRpcUrl: string }, CheckError> {
  if (isRecord(value) && value.configured === false) return err({ code: "STAGING_CONFIGURATION_PENDING" });
  if (!isRecord(value) || value.configured !== true || !isRecord(value.manifest) || value.manifest.chainId !== 31337)
    return err({ code: "STAGING_CONFIGURATION_INVALID" });
  // Wallets are given this address. Without it they cannot reach the test network.
  if (typeof value.localWalletRpc !== "string") return err({ code: "STAGING_WALLET_RPC_MISSING" });
  try {
    const url = new URL(value.localWalletRpc);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      return err({ code: "STAGING_WALLET_RPC_INVALID" });
    return ok({ walletRpcUrl: url.href });
  } catch { return err({ code: "STAGING_WALLET_RPC_INVALID" }); }
}

export function stagingHealth(value: unknown): Result<void, CheckError> {
  return isRecord(value) && value.status === "ok" && value.catalogProtocolVersion === 1
    ? ok(undefined) : err({ code: "STAGING_BACKEND_NOT_READY" });
}

export function stagingChain(value: unknown): Result<void, CheckError> {
  return isRecord(value) && value.jsonrpc === "2.0" && value.id === 1 && value.result === "0x7a69" && value.error === undefined
    ? ok(undefined) : err({ code: "STAGING_CHAIN_MISMATCH" });
}

async function requestJson(url: string, method: "GET" | "POST" = "GET"): Promise<Result<unknown, CheckError>> {
  try {
    const response = await fetch(url, {
      method, redirect: "manual", signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/json", ...(method === "POST" ? { "content-type": "application/json" } : {}) },
      ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) } : {}),
    });
    if (!response.ok) return err({ code: "STAGING_HTTP_FAILED", status: response.status });
    if (!response.headers.get("content-type")?.toLowerCase().includes("application/json"))
      return err({ code: "STAGING_JSON_RESPONSE_REQUIRED" });
    const value: unknown = await response.json();
    return ok(value);
  } catch { return err({ code: "STAGING_REQUEST_FAILED" }); }
}

/** The application's own routes, which reach the private API and the fork, and the separate public wallet address. */
export async function probeStagingHttp(origin: string): Promise<Result<void, SmokeError>> {
  const config = await requestJson(`${origin}/api/config`);
  if (config.kind === "error") return atStage(config.error, "http-config");
  const validated = stagingConfiguration(config.value);
  if (validated.kind === "error") return atStage(validated.error, "http-config");
  const health = await requestJson(`${origin}/api/v1/health`);
  if (health.kind === "error") return atStage(health.error, "http-health");
  const healthy = stagingHealth(health.value);
  if (healthy.kind === "error") return atStage(healthy.error, "http-health");
  for (const [stage, url] of [["http-rpc", `${origin}/api/rpc`], ["http-wallet-rpc", validated.value.walletRpcUrl]] as const) {
    const answer = await requestJson(url, "POST");
    if (answer.kind === "error") return atStage(answer.error, stage);
    const chain = stagingChain(answer.value);
    if (chain.kind === "error") return atStage(chain.error, stage);
  }
  return ok(undefined);
}

function sameOrigin(input: string, origin: string): boolean {
  try { return new URL(input).origin === origin; } catch { return false; }
}

const CONFIG_BODY_TIMEOUT_MS = 15_000;

/** Chromium can lose a body that the page has already read, so this copies the answer the application receives.
 * The application keeps its own request, promise and response. Literal source avoids tsx's function-name helper. */
const configCapture = (origin: string): string => `(() => {
  "use strict";
  const original = window.fetch;
  const isConfig = input => {
    try {
      const url = new URL(input instanceof Request ? input.url : input, document.baseURI);
      return url.origin === ${JSON.stringify(origin)} && url.pathname === "/api/config";
    } catch { return false; }
  };
  window.fetch = function (...args) {
    const answer = Reflect.apply(original, this, args);
    // Registered before the application's own handler, so the body is still unread when it is cloned.
    if (isConfig(args[0])) answer.then(async response => {
      if (response.ok) await window.stagingConfigBody(await response.clone().text());
    }).catch(() => { /* Without a copy the probe fails at its deadline. */ });
    return answer;
  };
})();`;

// Only fixed operation names may leave the browser. Never include params,
// query text, cursors, headers, wallet addresses or upstream error bodies.
export function browserOperation(path: string, body: string | null): string {
  if (path !== "/api/rpc" && path !== "/api/v1/load") return "other";
  const route = path === "/api/rpc" ? "rpc" : "load";
  if (!body) return route;
  let input: unknown;
  try { input = JSON.parse(body); } catch { return route; }
  if (Array.isArray(input)) return route + "-batch";
  if (!isRecord(input)) return route;
  if (route === "rpc") {
    switch (input.method) {
      case "eth_chainId": case "eth_getBlockByNumber": case "eth_blockNumber": case "eth_call": return input.method;
      default: return route;
    }
  }
  switch (input.kind) {
    case "bootstrap": case "totals": case "hydrate": case "query": case "continue": case "refresh": return input.kind;
    default: return route;
  }
}

export async function probeBrowser(browser: Browser, origin: string, viewport: Viewport): Promise<Result<void, SmokeError>> {
  let stage: SmokeStage = "browser-context";
  const counts: BrowserCounts = { failedRequests: 0, failedResponses: 0, pageErrors: 0, consoleErrors: 0 };
  const failure = (error: CheckError): Result<void, SmokeError> => err({ ...error, stage, viewport: viewport.name, counts: { ...counts } });
  let context: BrowserContext;
  try {
    context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.name === "mobile", hasTouch: viewport.name === "mobile", serviceWorkers: "block" });
  } catch { return failure({ code: "STAGING_BROWSER_CONTEXT_FAILED" }); }

  const inspect = async (): Promise<Result<void, SmokeError>> => {
    const page = await context.newPage();
    let temporary: CheckError | undefined;
    let permanentFailure = false;
    page.on("pageerror", () => { counts.pageErrors += 1; });
    page.on("console", message => { if (message.type() === "error") counts.consoleErrors += 1; });
    page.on("requestfailed", request => {
      if (sameOrigin(request.url(), origin) && request.failure()?.errorText !== "net::ERR_ABORTED") counts.failedRequests += 1;
    });
    page.on("response", response => {
      if (!sameOrigin(response.url(), origin) || response.status() < 400) return;
      const path = new URL(response.url()).pathname;
      if (!path.startsWith("/api/") && response.request().resourceType() !== "script") return;
      counts.failedResponses += 1;
      if (temporaryApiResponse(path, response.status()))
        temporary = { code: "STAGING_API_PENDING", status: response.status(), operation: browserOperation(path, response.request().postData()) };
      else permanentFailure = true;
    });
    const captured = Promise.withResolvers<unknown>();
    await page.exposeBinding("stagingConfigBody", (source, body: unknown) => {
      if (source.frame === page.mainFrame()) captured.resolve(body);
    });
    await page.addInitScript({ content: configCapture(origin) });
    stage = "browser-navigation";
    const [configResponse, navigation] = await Promise.all([
      page.waitForResponse(response => sameOrigin(response.url(), origin) && new URL(response.url()).pathname === "/api/config", { timeout: 45_000 }),
      page.goto(origin, { waitUntil: "domcontentloaded", timeout: 45_000 }),
    ]);
    if (!navigation || !navigation.ok() || !sameOrigin(page.url(), origin))
      return failure({ code: "STAGING_BROWSER_NAVIGATION_FAILED", ...(navigation ? { status: navigation.status() } : {}) });
    stage = "browser-config";
    if (!configResponse.ok()) return failure({ code: "STAGING_BROWSER_CONFIG_FAILED", status: configResponse.status() });
    const body = await Promise.race([captured.promise, delay(CONFIG_BODY_TIMEOUT_MS, undefined, { ref: false })]);
    if (typeof body !== "string") return failure({ code: "STAGING_BROWSER_CONFIG_UNREADABLE" });
    const configuration: unknown = JSON.parse(body);
    const valid = stagingConfiguration(configuration);
    if (valid.kind === "error") return failure(valid.error);
    // Both loading and application screens have a root; navigation exists only after hydration.
    stage = "browser-hydration";
    await page.locator("[data-fusion-root] nav:visible").first().waitFor({ state: "visible", timeout: 45_000 });
    stage = "browser-runtime";
    if (temporary && !permanentFailure && !counts.pageErrors && !counts.failedRequests) return failure(temporary);
    if (Object.values(counts).some(count => count > 0)) return failure({ code: "STAGING_BROWSER_RUNTIME_FAILED" });
    // A fresh fork can have no markets. Row counts are not a readiness condition.
    console.log(JSON.stringify({ check: "staging-browser", viewport: viewport.name, status: "passed" }));
    return ok(undefined);
  };

  let result: Result<void, SmokeError>;
  try { result = await inspect(); } catch { result = failure({ code: "STAGING_BROWSER_PROBE_FAILED" }); }
  try { await context.close(); } catch {
    if (result.kind === "ok") { stage = "browser-close"; return failure({ code: "STAGING_BROWSER_CONTEXT_CLOSE_FAILED" }); }
  }
  return result;
}

async function probeOnce(origin: string): Promise<Result<void, SmokeError>> {
  const http = await probeStagingHttp(origin);
  if (http.kind === "error") return http;
  console.log(JSON.stringify({ check: "staging-http", status: "passed", chainId: 31337 }));
  let browser: Browser;
  try { browser = await chromium.launch({ headless: true }); } catch { return atStage({ code: "CHROMIUM_UNAVAILABLE" }, "browser-launch"); }
  let result: Result<void, SmokeError> = ok(undefined);
  for (const viewport of VIEWPORTS) {
    result = await probeBrowser(browser, origin, viewport);
    if (result.kind === "error") break;
  }
  try { await browser.close(); } catch {
    if (result.kind === "ok") return atStage({ code: "STAGING_BROWSER_CLOSE_FAILED" }, "browser-close");
  }
  return result;
}

/** Replay can temporarily invalidate the load snapshot or make the API unavailable. */
export function temporaryApiResponse(path: string, status: number): boolean {
  return (path === "/api/v1/load" && status === 409) ||
    (path.startsWith("/api/") && [502, 503, 504].includes(status));
}

type ProbeResult = Result<void, SmokeError>;

/** Run the complete gate again with fresh browser contexts. Never combine partial successes. */
export async function verifyAfterReplay(
  probe: () => Promise<ProbeResult>,
  wait: (ms: number) => Promise<void> = ms => delay(ms),
): Promise<ProbeResult> {
  for (let attempt = 1; ; attempt++) {
    const result = await probe();
    if (result.kind === "ok" || attempt >= 4) return result;
    const { code, stage, status, counts } = result.error;
    if (counts?.pageErrors || counts?.failedRequests) return result;
    const unavailable = (code === "STAGING_HTTP_FAILED" || code === "STAGING_BROWSER_CONFIG_FAILED") &&
      status !== undefined && [502, 503, 504].includes(status);
    if (!unavailable && code !== "STAGING_API_PENDING" && code !== "STAGING_CONFIGURATION_PENDING") return result;
    console.warn(JSON.stringify({ check: "staging-smoke", attempt, stage, code, status, operation: result.error.operation, retry: true }));
    await wait(10_000 * attempt);
  }
}

export const smokeStaging = (origin: string) => verifyAfterReplay(() => probeOnce(origin));
