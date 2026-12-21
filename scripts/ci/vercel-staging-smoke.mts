import { chromium, type Browser } from "@playwright/test";
import { err, ok, some, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";
import { existingAutomationBypass, readBindings, validateCandidate, validateProject, VercelReader,
  type CheckError } from "./vercel-api.mjs";
import { automationHeaders, probeStagingHttp, stagingConfiguration } from "./vercel-staging-http.mjs";

type Viewport = { name: "desktop" | "mobile"; width: number; height: number };

async function probeBrowser(
  browser: Browser, origin: string, secret: Option<string>, viewport: Viewport,
): Promise<Result<void, CheckError>> {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.name === "mobile", hasTouch: viewport.name === "mobile", serviceWorkers: "block",
  });
  try {
    let failedRequests = 0;
    let failedResponses = 0;
    let pageErrors = 0;
    let consoleErrors = 0;
    await context.route("**/*", async route => {
      const request = route.request();
      const headers = automationHeaders(origin, request.url(), secret);
      if (Object.keys(headers).length === 0) {
        await route.continue();
        return;
      }
      try {
        // `continue({headers})` also applies custom headers to redirected requests.
        // Fetch exactly one hop, then let the browser route a redirect independently.
        const response = await route.fetch({
          headers: { ...request.headers(), ...headers }, maxRedirects: 0, timeout: 30_000,
        });
        await route.fulfill({ response });
      } catch {
        failedRequests += 1;
        await route.abort("failed");
      }
    });
    const page = await context.newPage();
    page.on("pageerror", () => { pageErrors += 1; });
    page.on("console", message => { if (message.type() === "error") consoleErrors += 1; });
    page.on("requestfailed", request => {
      if (new URL(request.url()).origin === origin && request.failure()?.errorText !== "net::ERR_ABORTED")
        failedRequests += 1;
    });
    page.on("response", response => {
      const url = new URL(response.url());
      if (url.origin === origin && response.status() >= 400
        && (url.pathname.startsWith("/api/") || response.request().resourceType() === "script"))
        failedResponses += 1;
    });
    const [configResponse, navigation] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === origin && url.pathname === "/api/config";
      }, { timeout: 45_000 }),
      page.goto(origin, { waitUntil: "domcontentloaded", timeout: 45_000 }),
    ]);
    if (!navigation || !navigation.ok() || new URL(page.url()).origin !== origin || !configResponse.ok())
      return err({ code: "STAGING_BROWSER_NAVIGATION_FAILED" });
    const configuration: unknown = await configResponse.json();
    const valid = stagingConfiguration(configuration);
    if (valid.kind === "error") return valid;
    // Both the loading page and the application have a root. Navigation exists only in the hydrated application.
    await page.locator("[data-fusion-root] nav:visible").first().waitFor({ state: "visible", timeout: 45_000 });
    if (failedRequests || failedResponses || pageErrors || consoleErrors)
      return err({ code: "STAGING_BROWSER_RUNTIME_FAILED" });
    // A fresh persistent fork can have no markets. Row counts are deliberately not a readiness condition.
    console.log(JSON.stringify({ check: "staging-browser", viewport: viewport.name, status: "passed" }));
    return ok(undefined);
  } catch {
    return err({ code: "STAGING_BROWSER_PROBE_FAILED" });
  } finally {
    await context.close();
  }
}

async function main(): Promise<Result<void, CheckError>> {
  const [idOrUrl, sha] = process.argv.slice(2);
  if (!idOrUrl || !sha) return err({ code: "STAGING_SMOKE_ARGUMENTS_INVALID" });
  const bindings = readBindings(process.env);
  if (bindings.kind === "error") return bindings;
  const reader = new VercelReader(bindings.value);
  const project = await reader.project();
  if (project.kind === "error") return project;
  const safeProject = validateProject(project.value, bindings.value);
  if (safeProject.kind === "error") return safeProject;
  const deployment = await reader.deployment(idOrUrl);
  if (deployment.kind === "error") return deployment;
  const candidate = validateCandidate(deployment.value, bindings.value, sha, "STAGING");
  if (candidate.kind === "error") return candidate;
  let secret = existingAutomationBypass(project.value);
  const provided = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (provided !== undefined) {
    if (!/^[\x21-\x7e]{16,4096}$/.test(provided)) return err({ code: "AUTOMATION_CREDENTIAL_INVALID" });
    secret = some(provided);
  }
  // If no approved credential exists, try public access. A login redirect fails without changing project protection.
  const http = await probeStagingHttp(candidate.value.url, secret);
  if (http.kind === "error") return http;
  console.log(JSON.stringify({ check: "staging-http", status: "passed", chainId: 31337 }));
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    return err({ code: "CHROMIUM_UNAVAILABLE" });
  }
  try {
    const viewports: Viewport[] = [
      { name: "desktop", width: 1440, height: 900 }, { name: "mobile", width: 390, height: 844 },
    ];
    for (const viewport of viewports) {
      const result = await probeBrowser(browser, candidate.value.url, secret, viewport);
      if (result.kind === "error") return result;
    }
    console.log(JSON.stringify({ check: "staging-smoke", deploymentId: candidate.value.id, status: "passed" }));
    return ok(undefined);
  } finally {
    await browser.close();
  }
}

void main().then(result => {
  if (result.kind === "error") {
    console.error(JSON.stringify({ check: "staging-smoke", ...result.error }));
    process.exitCode = 1;
  }
}).catch(() => {
  console.error(JSON.stringify({ check: "staging-smoke", code: "UNEXPECTED_FAILURE" }));
  process.exitCode = 1;
});
