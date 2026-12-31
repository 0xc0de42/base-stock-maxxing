import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { err, ok, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";
import { fileDigest, preparePreviewOutput, readPreviewArtifact } from "./preview-artifact.mjs";
import { PREVIEW_CSP, PREVIEW_REPOSITORY, previewContext, previewUploadDiagnostic, validateCurrentPullRequest,
  type PreviewContext, type PreviewError, type PreviewFile, type PreviewManifest } from "./preview-policy.mjs";
import { deploymentReference, validatePreviewDomains } from "./vercel-deployment-policy.mjs";
import { existingAutomationBypass, FUSION_TEAM_ID, isRecord, readBindings, validateCandidate, validateProject,
  VercelReader, type Candidate, type VercelBindings } from "./vercel-api.mjs";
import { automationHeaders } from "./vercel-staging-http.mjs";

// GRAD7 is the stable token in the fusion-preview-1 sample data. Do not import application code into this publisher.
const PREVIEW_ENTRY_ROUTES = ["/", "/launch", "/portfolio/0x000000000000000000000000000000007007a55e"] as const;

async function currentPullRequest(context: PreviewContext): Promise<Result<void, PreviewError>> {
  const token = process.env.GITHUB_TOKEN;
  if (!token || /[\r\n]/.test(token)) return err({ code: "PREVIEW_GITHUB_READ_TOKEN_MISSING" });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(`https://api.github.com/repos/${PREVIEW_REPOSITORY}/pulls/${context.pullRequest}`, {
      redirect: "error", signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!response.ok) return err({ code: "PREVIEW_PULL_REQUEST_READ_FAILED", status: response.status });
    const value: unknown = await response.json();
    return validateCurrentPullRequest(value, context);
  } catch { return err({ code: "PREVIEW_PULL_REQUEST_READ_FAILED" }); }
  finally { clearTimeout(timer); }
}

/** Provider stdout/stderr stay private; the validated deployment identity is the only published output. */
async function upload(directory: string, bindings: VercelBindings, context: PreviewContext): Promise<Result<string, PreviewError>> {
  const env: NodeJS.ProcessEnv = { CI: "1", VERCEL_TELEMETRY_DISABLED: "1", VERCEL_TOKEN: bindings.token,
    VERCEL_ORG_ID: bindings.orgId, VERCEL_PROJECT_ID: bindings.projectId };
  for (const name of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP"])
    if (process.env[name] !== undefined) env[name] = process.env[name];
  const args = ["deploy", "--prebuilt", "--environment=preview", "--yes", "--scope", bindings.orgId,
    "--meta", "prPreviewPolicy=fixture-3h-v1", "--meta", `previewPR=${context.pullRequest}`,
    "--meta", `fusionCommitSha=${context.sourceSha}`, "--meta", "fusionEnvironment=PREVIEW",
    "--meta", `fusionHeadSha=${context.headSha}`, "--meta", `fusionPullRequest=${context.pullRequest}`,
    "--meta", `githubCommitSha=${context.sourceSha}`, "--env", "ENV=PREVIEW",
    // Send the toolbar override in both deployment scopes; prebuilt uploads still carry build.env.
    // Ordinary-response verification below rejects any remaining injection.
    "--env", "VERCEL_PREVIEW_FEEDBACK_ENABLED=0", "--build-env", "VERCEL_PREVIEW_FEEDBACK_ENABLED=0"];
  return new Promise(resolveResult => {
    const child = spawn("vercel", args, { cwd: directory, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let failure: string | undefined;
    let forced: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const terminate = (signal: "SIGTERM" | "SIGKILL") => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, signal); }
      catch (cause: unknown) { if (!isRecord(cause) || cause.code !== "ESRCH") failure = "PREVIEW_CLI_PROCESS_STOP_FAILED"; }
    };
    const stop = (code: string) => {
      if (failure !== undefined) return;
      failure = code;
      terminate("SIGTERM");
      forced = setTimeout(() => terminate("SIGKILL"), 1000);
    };
    const cancel = () => stop("PREVIEW_UPLOAD_CANCELLED");
    process.once("SIGTERM", cancel); process.once("SIGINT", cancel);
    const timer = setTimeout(() => stop("PREVIEW_UPLOAD_TIMEOUT"), 10 * 60_000);
    const finish = (result: Result<string, PreviewError>) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer); if (forced !== undefined) clearTimeout(forced);
      process.removeListener("SIGTERM", cancel); process.removeListener("SIGINT", cancel);
      resolveResult(result);
    };
    const capture = (destination: Buffer[], chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) stop("PREVIEW_CLI_OUTPUT_LIMIT");
      else destination.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
    child.once("error", () => finish(err({ code: "PREVIEW_CLI_START_FAILED" })));
    child.once("close", code => {
      terminate("SIGKILL");
      const status = code !== null ? { status: code } : {};
      if (failure !== undefined) return finish(err({ code: failure, ...status }));
      if (code !== 0) return finish(err({ code: "PREVIEW_CLI_UPLOAD_FAILED", ...status,
        ...previewUploadDiagnostic(Buffer.concat(stderr).toString("utf8")) }));
      finish(deploymentReference(Buffer.concat(stdout).toString("utf8")));
    });
  });
}

async function verifyFile(origin: string, file: PreviewFile, secret: Option<string>, pathname = `/${file.path}`): Promise<Result<void, PreviewError>> {
  const url = new URL(pathname, origin);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, { redirect: "error", cache: "no-store", signal: controller.signal,
      headers: automationHeaders(origin, url.href, secret) });
    if (!response.ok || response.headers.get("content-security-policy") !== PREVIEW_CSP) {
      console.error(JSON.stringify({ check: "preview-published-response", path: url.pathname, status: response.status,
        cspMatches: response.headers.get("content-security-policy") === PREVIEW_CSP }));
      return err({ code: "PREVIEW_PUBLISHED_RESPONSE_INVALID", status: response.status });
    }
    const reader = response.body?.getReader();
    if (!reader) return err({ code: "PREVIEW_PUBLISHED_CONTENT_EMPTY" });
    const chunks: Uint8Array[] = [];
    let size = 0;
    const mismatch = () => {
      const bytes = Buffer.concat(chunks);
      console.error(JSON.stringify({ check: "preview-published-content", path: url.pathname,
        expectedBytes: file.size, observedBytes: size, expectedSha256: file.sha256, observedSha256: fileDigest(bytes),
        bodyComplete: size <= file.size,
        toolbarMarker: file.path.endsWith(".html") && /vercel\.live|vercel-toolbar|_vercel\/(?:feedback|toolbar)/i.test(bytes.toString("utf8")),
      }));
      return err({ code: "PREVIEW_PUBLISHED_CONTENT_MISMATCH" });
    };
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      chunks.push(part.value);
      if (size > file.size) { await reader.cancel(); return mismatch(); }
    }
    if (size !== file.size || fileDigest(Buffer.concat(chunks)) !== file.sha256)
      return mismatch();
    return ok(undefined);
  } catch {
    console.error(JSON.stringify({ check: "preview-published-content", path: url.pathname,
      code: "PREVIEW_PUBLISHED_CONTENT_UNREADABLE" }));
    return err({ code: "PREVIEW_PUBLISHED_CONTENT_UNREADABLE" });
  }
  finally { clearTimeout(timer); }
}

async function verifyPublished(candidate: Candidate, manifest: PreviewManifest, secret: Option<string>): Promise<Result<void, PreviewError>> {
  const index = manifest.files.find(file => file.path === "index.html");
  if (!index) return err({ code: "PREVIEW_ENTRY_MISSING" });
  // Test provider routing with ordinary HTTP, comparing each direct route to the tested index and CSP.
  for (const pathname of PREVIEW_ENTRY_ROUTES) {
    const route = await verifyFile(candidate.url, index, secret, pathname);
    if (route.kind === "error") return route;
  }
  // Bounded parallel reads compare exact tested bytes. No browser/PR JavaScript runs with credentials.
  for (let offset = 0; offset < manifest.files.length; offset += 6) {
    const results = await Promise.all(manifest.files.slice(offset, offset + 6).map(file => verifyFile(candidate.url, file, secret)));
    for (const result of results) if (result.kind === "error") return result;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const url = new URL("/api/config", candidate.url);
    const response = await fetch(url, { redirect: "error", signal: controller.signal,
      headers: automationHeaders(candidate.url, url.href, secret) });
    await response.body?.cancel();
    return response.status === 404 ? ok(undefined) : err({ code: "PREVIEW_UNEXPECTED_API_ROUTE", status: response.status });
  } catch { return err({ code: "PREVIEW_API_ABSENCE_CHECK_FAILED" }); }
  finally { clearTimeout(timer); }
}

async function main(): Promise<Result<void, PreviewError>> {
  const artifactArg = process.argv[2];
  if (process.env.ENV !== "PREVIEW" || process.argv.length !== 3 || !artifactArg || !process.env.RUNNER_TEMP || !process.env.GITHUB_EVENT_PATH)
    return err({ code: "PREVIEW_PUBLISH_ARGUMENTS_INVALID" });
  const event: unknown = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const context = previewContext(process.env, event);
  if (context.kind === "error") return context;
  const bindings = readBindings(process.env);
  if (bindings.kind === "error") return bindings;
  if (bindings.value.orgId !== FUSION_TEAM_ID) return err({ code: "PREVIEW_VERCEL_TEAM_MISMATCH" });
  const artifact = resolve(artifactArg);
  if (!artifact.startsWith(`${resolve(process.env.RUNNER_TEMP)}/`)) return err({ code: "PREVIEW_ARTIFACT_MUST_USE_RUNNER_TEMP" });
  const manifest = await readPreviewArtifact(artifact, context.value);
  if (manifest.kind === "error") return manifest;
  const current = await currentPullRequest(context.value);
  if (current.kind === "error") return current;
  const reader = new VercelReader(bindings.value);
  const project = await reader.project();
  if (project.kind === "error") return project;
  const identity = validateProject(project.value, bindings.value);
  if (identity.kind === "error") return identity;
  const domains = await reader.previewDomains();
  if (domains.kind === "error") return domains;
  const domainPolicy = validatePreviewDomains(domains.value);
  if (domainPolicy.kind === "error") return domainPolicy;
  const before = await reader.stagingAlias();
  if (before.kind === "error") return before;
  const directory = await mkdtemp(join(process.env.RUNNER_TEMP, "fusion-preview-publication-"));
  try {
    const output = await preparePreviewOutput(artifact, directory, manifest.value);
    if (output.kind === "error") return output;
    // Link only the known project; no project settings or environment values are downloaded.
    await writeFile(join(directory, ".vercel", "project.json"), JSON.stringify({ projectId: bindings.value.projectId, orgId: bindings.value.orgId }) + "\n", { mode: 0o600 });
    await mkdir(join(directory, "frontend"));
    const uploaded = await upload(directory, bindings.value, context.value);
    if (uploaded.kind === "error") return uploaded;
    const rawCandidate = await reader.deployment(uploaded.value);
    if (rawCandidate.kind === "error") return rawCandidate;
    const candidate = validateCandidate(rawCandidate.value, bindings.value, context.value.sourceSha, "PREVIEW");
    if (candidate.kind === "error") return candidate;
    const after = await reader.stagingAlias();
    if (after.kind === "error") return after;
    if (after.value.deploymentId !== before.value.deploymentId) return err({ code: "PREVIEW_STAGING_ALIAS_CHANGED" });
    console.log(JSON.stringify({ check: "preview-candidate", deploymentId: candidate.value.id, url: candidate.value.url,
      sourceSha: context.value.sourceSha, headSha: context.value.headSha, stagingAliasUnchanged: true }));
    const verified = await verifyPublished(candidate.value, manifest.value, existingAutomationBypass(project.value));
    if (verified.kind === "error") return verified;
    const latest = await currentPullRequest(context.value);
    if (latest.kind === "error") return latest;
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
      `preview_url=${candidate.value.url}\npreview_id=${candidate.value.id}\nsource_sha=${context.value.sourceSha}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## Fusion PR preview\n\n[Open the tested frontend preview](${candidate.value.url})\n\n` +
      `PR #${context.value.pullRequest}; tested merge commit \`${context.value.sourceSha}\`; feature head \`${context.value.headSha}\`.\n\n` +
      `Expires after three hours or when replaced. Uses sample data with no backend, fork or RPC. Existing Google Fonts remain a public styling dependency.\n\n` +
      `Desktop/mobile fixture and read-only checks passed on the runner. All ${manifest.value.files.length} published static files match the tested bytes. Direct root, launch and GRAD7 detail routes serve the tested entry with the required CSP. Vercel project access protection remains unchanged.\n`);
    console.log(JSON.stringify({ check: "preview-publication", status: "passed", sourceSha: context.value.sourceSha,
      headSha: context.value.headSha, pullRequest: context.value.pullRequest, deploymentId: candidate.value.id,
      url: candidate.value.url, staticFilesVerified: manifest.value.files.length, entryRoutesVerified: PREVIEW_ENTRY_ROUTES,
      stagingAliasUnchanged: true }));
    return ok(undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

void main().then(result => {
  if (result.kind === "error") { console.error(JSON.stringify({ check: "preview-publish", ...result.error })); process.exitCode = 1; }
}).catch(() => { console.error(JSON.stringify({ check: "preview-publish", code: "PREVIEW_PUBLICATION_UNEXPECTED_FAILURE" })); process.exitCode = 1; });
