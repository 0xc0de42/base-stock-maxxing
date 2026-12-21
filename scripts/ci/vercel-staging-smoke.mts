import { chromium, type Browser, type BrowserContext } from "@playwright/test";
import { err, ok, some, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";
import { deploymentTargetObservation, existingAutomationBypass, readBindings, STAGING_ALIAS, validateCandidate, validateCurrentStaging, validateProject, VercelReader,
  type BrowserCounts, type Candidate, type CheckError, type CheckStage, type CurrentStaging, type VercelBindings } from "./vercel-api.mjs";
import { automationHeaders, probeStagingHttp, stagingConfiguration } from "./vercel-staging-http.mjs";
import { observePreviewDomains, observePreviewEnvironment } from "./vercel-deployment-policy.mjs";

type Viewport = { name: "desktop" | "mobile"; width: number; height: number };
type CandidateMode = "candidate" | "candidate-http" | "release-alias";
type SmokeInput = { mode: "current" } | { mode: CandidateMode; idOrUrl: string; sha: string };
type SmokeTarget = { mode: "current"; deployment: CurrentStaging } | { mode: CandidateMode; deployment: Candidate };

function atStage(error: CheckError, stage: CheckStage): Result<never, CheckError> {
  return err({ ...error, stage });
}

function sameOrigin(input: string, origin: string): boolean {
  try { return new URL(input).origin === origin; } catch { return false; }
}

/** These observations concern the next upload; they do not change the served-app health verdict. */
async function observeCandidateConfiguration(reader: VercelReader, project: unknown): Promise<void> {
  const environment = observePreviewEnvironment(project);
  console.log(JSON.stringify({ check: "candidate-configuration", mode: "current", component: "preview-environment",
    ...(environment.kind === "ok"
      ? { status: environment.value.guardPassed ? "passed" : "blocked", ...environment.value }
      : { status: "unavailable", code: environment.error.code }),
    mutationPerformed: false, servedAppHealthIndependent: true }));
  const domains = await reader.previewDomains();
  const observedDomains = domains.kind === "error" ? domains : observePreviewDomains(domains.value);
  console.log(JSON.stringify({ check: "candidate-configuration", mode: "current", component: "preview-domains",
    ...(observedDomains.kind === "ok"
      ? { status: observedDomains.value.guardPassed ? "passed" : "blocked", ...observedDomains.value }
      : { status: "unavailable", code: observedDomains.error.code,
        ...(observedDomains.error.status === undefined ? {} : { statusCode: observedDomains.error.status }) }),
    mutationPerformed: false, servedAppHealthIndependent: true }));
}

async function resolveTarget(
  reader: VercelReader, bindings: VercelBindings, input: SmokeInput,
): Promise<Result<SmokeTarget, CheckError>> {
  if (input.mode === "current") {
    const alias = await reader.stagingAlias();
    if (alias.kind === "error") return atStage(alias.error, "alias-before");
    const deployment = await reader.deployment(alias.value.deploymentId);
    if (deployment.kind === "error") return atStage(deployment.error, "deployment-read");
    console.log(JSON.stringify({ check: "current-staging-target", ...deploymentTargetObservation(deployment.value) }));
    const current = validateCurrentStaging(deployment.value, bindings, alias.value.deploymentId);
    if (current.kind === "error") return atStage(current.error, "deployment-identity");
    return ok({ mode: "current", deployment: current.value });
  }
  const deployment = await reader.deployment(input.idOrUrl);
  if (deployment.kind === "error") return atStage(deployment.error, "deployment-read");
  // Candidate mode retains its exact reviewed-SHA and custom metadata requirements.
  const candidate = validateCandidate(deployment.value, bindings, input.sha, "STAGING");
  if (candidate.kind === "error") return atStage(candidate.error, "deployment-identity");
  if (input.mode === "release-alias") {
    const alias = await reader.stagingAlias();
    if (alias.kind === "error") return atStage(alias.error, "alias-before");
    if (alias.value.deploymentId !== candidate.value.id)
      return atStage({ code: "STAGING_ALIAS_DEPLOYMENT_MISMATCH" }, "alias-before");
  }
  return ok({ mode: input.mode, deployment: candidate.value });
}

async function probeBrowser(
  browser: Browser, origin: string, secret: Option<string>, viewport: Viewport,
): Promise<Result<void, CheckError>> {
  let stage: CheckStage = "browser-context";
  const counts: BrowserCounts = { failedRequests: 0, failedResponses: 0, pageErrors: 0, consoleErrors: 0, routeFailures: 0 };
  const failure = (error: CheckError): Result<void, CheckError> => err({
    ...error, stage, viewport: viewport.name, counts: { ...counts },
  });
  let context: BrowserContext;
  try {
    context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: viewport.name === "mobile", hasTouch: viewport.name === "mobile", serviceWorkers: "block",
    });
  } catch {
    return failure({ code: "STAGING_BROWSER_CONTEXT_FAILED" });
  }

  const inspect = async (): Promise<Result<void, CheckError>> => {
    stage = "browser-routing";
    await context.route("**/*", async route => {
      const request = route.request();
      const headers = automationHeaders(origin, request.url(), secret);
      try {
        if (Object.keys(headers).length === 0) {
          await route.continue();
          return;
        }
        // Continuing with headers would also apply them to redirected requests.
        // Fetch one hop, then let the browser route each redirect independently.
        const response = await route.fetch({
          headers: { ...request.headers(), ...headers }, maxRedirects: 0, timeout: 30_000,
        });
        await route.fulfill({ response });
      } catch {
        counts.routeFailures += 1;
        try { await route.abort("failed"); } catch { /* The request may already have closed. */ }
      }
    });
    const page = await context.newPage();
    page.on("pageerror", () => { counts.pageErrors += 1; });
    page.on("console", message => { if (message.type() === "error") counts.consoleErrors += 1; });
    page.on("requestfailed", request => {
      if (sameOrigin(request.url(), origin) && request.failure()?.errorText !== "net::ERR_ABORTED")
        counts.failedRequests += 1;
    });
    page.on("response", response => {
      if (!sameOrigin(response.url(), origin)) return;
      const url = new URL(response.url());
      if (response.status() >= 400
        && (url.pathname.startsWith("/api/") || response.request().resourceType() === "script"))
        counts.failedResponses += 1;
    });
    stage = "browser-navigation";
    const [configResponse, navigation] = await Promise.all([
      page.waitForResponse(response => sameOrigin(response.url(), origin)
        && new URL(response.url()).pathname === "/api/config", { timeout: 45_000 }),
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
    // A fresh persistent fork can have no markets. Row counts are not a readiness condition.
    console.log(JSON.stringify({ check: "staging-browser", viewport: viewport.name, status: "passed", counts: { ...counts } }));
    return ok(undefined);
  };

  let result: Result<void, CheckError>;
  try { result = await inspect(); } catch { result = failure({ code: "STAGING_BROWSER_PROBE_FAILED" }); }
  try { await context.close(); } catch {
    if (result.kind === "ok") {
      stage = "browser-close";
      return failure({ code: "STAGING_BROWSER_CONTEXT_CLOSE_FAILED" });
    }
  }
  return result;
}

async function probeApplication(origin: string, secret: Option<string>): Promise<Result<void, CheckError>> {
  const http = await probeStagingHttp(origin, secret);
  if (http.kind === "error") return http;
  console.log(JSON.stringify({ check: "staging-http", status: "passed", chainId: 31337 }));
  let browser: Browser;
  try { browser = await chromium.launch({ headless: true }); } catch {
    return atStage({ code: "CHROMIUM_UNAVAILABLE" }, "browser-launch");
  }
  let result: Result<void, CheckError> = ok(undefined);
  try {
    const viewports: Viewport[] = [
      { name: "desktop", width: 1440, height: 900 }, { name: "mobile", width: 390, height: 844 },
    ];
    for (const viewport of viewports) {
      result = await probeBrowser(browser, origin, secret, viewport);
      if (result.kind === "error") break;
    }
  } catch {
    result = atStage({ code: "STAGING_BROWSER_PROBE_FAILED" }, "browser-runtime");
  }
  try { await browser.close(); } catch {
    if (result.kind === "ok") return atStage({ code: "STAGING_BROWSER_CLOSE_FAILED" }, "browser-close");
  }
  return result;
}

async function main(): Promise<Result<void, CheckError>> {
  const args = process.argv.slice(2);
  const [idOrUrl, sha, explicitSha] = args;
  let input: SmokeInput;
  if (idOrUrl === "current" && args.length === 1) input = { mode: "current" };
  else if ((idOrUrl === "candidate-http" || idOrUrl === "release-alias") && sha && explicitSha && args.length === 3)
    input = { mode: idOrUrl, idOrUrl: sha, sha: explicitSha };
  else if (idOrUrl && idOrUrl !== "current" && sha && args.length === 2) input = { mode: "candidate", idOrUrl, sha };
  else return atStage({ code: "STAGING_SMOKE_ARGUMENTS_INVALID" }, "arguments");
  const bindings = readBindings(process.env);
  if (bindings.kind === "error") return atStage(bindings.error, "bindings");
  const reader = new VercelReader(bindings.value);
  const project = await reader.project();
  if (project.kind === "error") return atStage(project.error, "project-read");
  const safeProject = validateProject(project.value, bindings.value);
  if (safeProject.kind === "error") return atStage(safeProject.error, "project-identity");
  if (input.mode === "current") await observeCandidateConfiguration(reader, project.value);
  const target = await resolveTarget(reader, bindings.value, input);
  if (target.kind === "error") return target;
  const identity = target.value.mode === "current"
    ? { mode: "current", deploymentId: target.value.deployment.id,
      vercelTarget: target.value.deployment.target,
      sourceSha: target.value.deployment.sourceSha.kind === "some" ? target.value.deployment.sourceSha.value : "unknown",
      releaseCommitVerified: false }
    : { mode: target.value.mode, deploymentId: target.value.deployment.id, sourceSha: target.value.deployment.sha,
      vercelTarget: target.value.deployment.target,
      candidateCommitMetadataVerified: true };
  console.log(JSON.stringify({ check: "staging-identity", ...identity, status: "passed" }));
  let secret = existingAutomationBypass(project.value);
  const provided = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (provided !== undefined) {
    if (!/^[\x21-\x7e]{16,4096}$/.test(provided)) return atStage({ code: "AUTOMATION_CREDENTIAL_INVALID" }, "credential");
    secret = some(provided);
  }
  // No new credential is created. Without an approved credential, public access must pass unchanged protection.
  const result = target.value.mode === "candidate-http"
    ? await probeStagingHttp(target.value.deployment.url, secret)
    : await probeApplication(target.value.mode === "release-alias" ? `https://${STAGING_ALIAS}` : target.value.deployment.url, secret);
  if (target.value.mode === "current" || target.value.mode === "release-alias") {
    // Recheck failed probes too, so a concurrent handover cannot be mistaken for a stable baseline.
    const after = await reader.stagingAlias();
    if (after.kind === "error") return atStage(after.error, "alias-after");
    if (after.value.deploymentId !== target.value.deployment.id)
      return atStage({ code: "STAGING_ALIAS_CHANGED_DURING_SMOKE" }, "alias-stability");
  }
  if (result.kind === "error") return result;
  console.log(JSON.stringify({ check: "staging-smoke", ...identity, status: "passed",
    browserVerified: target.value.mode !== "candidate-http",
    ...(target.value.mode === "current" || target.value.mode === "release-alias" ? { aliasUnchanged: true } : {}) }));
  return ok(undefined);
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
