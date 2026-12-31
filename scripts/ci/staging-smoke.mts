/** Read-only smoke of the public staging application over HTTP and in a browser. The release coordinator runs it
 * before a release commits. Diagnostics name a stage, a status and counts, never a response body. */
import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";

export type SmokeStage = "http-config" | "http-health" | "http-rpc" | "http-wallet-rpc" | "browser-launch" | "browser-context"
  | "browser-navigation" | "browser-config" | "browser-hydration" | "browser-runtime" | "browser-close";
type BrowserCounts = { failedRequests: number; failedResponses: number; pageErrors: number; consoleErrors: number };
type Viewport = { name: "desktop" | "mobile"; width: number; height: number };
type CheckError = { code: string; status?: number };
export type SmokeError = CheckError & { stage: SmokeStage; viewport?: Viewport["name"]; counts?: BrowserCounts };

const VIEWPORTS: readonly Viewport[] = [{ name: "desktop", width: 1440, height: 900 }, { name: "mobile", width: 390, height: 844 }];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const atStage = (error: CheckError, stage: SmokeStage): Result<never, SmokeError> => err({ ...error, stage });

export function stagingConfiguration(value: unknown): Result<{ walletRpcUrl: string }, CheckError> {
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

async function probeBrowser(browser: Browser, origin: string, viewport: Viewport): Promise<Result<void, SmokeError>> {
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
    page.on("pageerror", () => { counts.pageErrors += 1; });
    page.on("console", message => { if (message.type() === "error") counts.consoleErrors += 1; });
    page.on("requestfailed", request => {
      if (sameOrigin(request.url(), origin) && request.failure()?.errorText !== "net::ERR_ABORTED") counts.failedRequests += 1;
    });
    page.on("response", response => {
      if (!sameOrigin(response.url(), origin) || response.status() < 400) return;
      if (new URL(response.url()).pathname.startsWith("/api/") || response.request().resourceType() === "script") counts.failedResponses += 1;
    });
    stage = "browser-navigation";
    const [configResponse, navigation] = await Promise.all([
      page.waitForResponse(response => sameOrigin(response.url(), origin) && new URL(response.url()).pathname === "/api/config", { timeout: 45_000 }),
      page.goto(origin, { waitUntil: "domcontentloaded", timeout: 45_000 }),
    ]);
    if (!navigation || !navigation.ok() || !sameOrigin(page.url(), origin))
      return failure({ code: "STAGING_BROWSER_NAVIGATION_FAILED", ...(navigation ? { status: navigation.status() } : {}) });
    stage = "browser-config";
    if (!configResponse.ok()) return failure({ code: "STAGING_BROWSER_CONFIG_FAILED", status: configResponse.status() });
    const configuration: unknown = await configResponse.json();
    const valid = stagingConfiguration(configuration);
    if (valid.kind === "error") return failure(valid.error);
    // Both loading and application screens have a root; navigation exists only after hydration.
    stage = "browser-hydration";
    await page.locator("[data-fusion-root] nav:visible").first().waitFor({ state: "visible", timeout: 45_000 });
    stage = "browser-runtime";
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

export async function smokeStaging(origin: string): Promise<Result<void, SmokeError>> {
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
