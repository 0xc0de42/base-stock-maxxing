import { stripVTControlCharacters } from "node:util";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { GITHUB_REPO_ID, isRecord } from "./vercel-api.mjs";

export const PREVIEW_REPOSITORY = "investifi/base-stock-maxxing";
export const PREVIEW_FILE_LIMIT = 8 * 1024 * 1024;
export const PREVIEW_TOTAL_LIMIT = 64 * 1024 * 1024;
export const PREVIEW_FILE_COUNT = 1000;
export const PREVIEW_CSP = "default-src 'self'; connect-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'";

export type PreviewError = { code: string; stage?: string; status?: number; count?: number; viewport?: "desktop" | "mobile" };
export type PreviewContext = { sourceSha: string; headSha: string; pullRequest: number; runId: string; runAttempt: string };
export type PreviewFile = { path: string; size: number; sha256: string };
export type PreviewManifest = PreviewContext & {
  version: 1; environment: "PREVIEW"; fixtureVersion: "fusion-preview-1";
  files: PreviewFile[]; browser: { desktop: "passed"; mobile: "passed"; applicationRequests: 0; walletRequests: 0 };
};

type PreviewUploadDiagnostic = {
  stage: "cli" | "project-read" | "deploy";
  reason: "git-author" | "team-mismatch" | "project-settings" | "access-denied" | "prebuilt-output"
    | "team-blocked" | "deployment-limit" | "repository" | "git-reference" | "unclassified";
};

/** Never return provider text, which can include credentials, team names, emails and private URLs. */
export function previewUploadDiagnostic(stderr: string): PreviewUploadDiagnostic {
  stderr = stripVTControlCharacters(stderr);
  const stage = /^Deploying /m.test(stderr) ? "deploy" : /^Retrieving project/m.test(stderr) ? "project-read" : "cli";
  const message = /^[ \t]*(?:Error:|✗|⨯) +(.{1,1024})/im.exec(stderr)?.[1] ?? "";
  if (/\b(?:git|commit) author\b/i.test(message))
    return { stage, reason: "git-author" };
  if (/\b(?:repository|github (?:integration|app)|git provider)\b/i.test(message))
    return { stage, reason: "repository" };
  if (/\b(?:git (?:ref|branch|commit)|commit sha|githubCommitSha)\b/i.test(message))
    return { stage, reason: "git-reference" };
  if (message.startsWith("This directory links to a project in a different team."))
    return { stage, reason: "team-mismatch" };
  if (message.startsWith("Could not retrieve Project Settings."))
    return { stage, reason: "project-settings" };
  if (/^(?:You (?:do not|don't) have (?:access|permission)|Forbidden\b|This token can't read your account)/i.test(message))
    return { stage, reason: "access-denied" };
  if (/no prebuilt output found|prebuilt output .+ was built with target environment/i.test(message))
    return { stage, reason: "prebuilt-output" };
  if (/^Your Team exceeded our fair use limits and has been blocked\./i.test(message))
    return { stage, reason: "team-blocked" };
  if (message.startsWith("You have been creating deployments at a very fast pace."))
    return { stage, reason: "deployment-limit" };
  return { stage, reason: "unclassified" };
}

export function previewContext(env: NodeJS.ProcessEnv, event: unknown): Result<PreviewContext, PreviewError> {
  const pr = isRecord(event) ? event.pull_request : undefined;
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_REPOSITORY !== PREVIEW_REPOSITORY
    || env.GITHUB_REPOSITORY_ID !== String(GITHUB_REPO_ID)
    || env.GITHUB_EVENT_NAME !== "pull_request" || !isRecord(pr)
    || !isRecord(pr.head) || !isRecord(pr.head.repo) || pr.head.repo.full_name !== PREVIEW_REPOSITORY
    || !isRecord(pr.base) || !isRecord(pr.base.repo) || pr.base.repo.full_name !== PREVIEW_REPOSITORY
    || pr.base.ref !== "master" || !isRecord(event) || !Number.isSafeInteger(event.number)
    || typeof event.number !== "number" || event.number < 1 || env.GITHUB_REF !== `refs/pull/${event.number}/merge`
    || typeof pr.head.sha !== "string" || !/^[a-f0-9]{40}$/.test(pr.head.sha)
    || !env.GITHUB_SHA || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA)
    || !env.GITHUB_RUN_ID || !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID)
    || env.GITHUB_RUN_ATTEMPT !== "1" || event.action !== "labeled"
    || !isRecord(event.label) || event.label.name !== "preview")
    return err({ code: "PREVIEW_TRUSTED_PR_CONTEXT_REQUIRED" });
  return ok({ sourceSha: env.GITHUB_SHA, headSha: pr.head.sha, pullRequest: event.number,
    runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT });
}

export function validateCurrentPullRequest(value: unknown, context: PreviewContext): Result<void, PreviewError> {
  if (!isRecord(value) || value.state !== "open" || value.number !== context.pullRequest
    || !isRecord(value.head) || value.head.sha !== context.headSha || !isRecord(value.head.repo)
    || value.head.repo.full_name !== PREVIEW_REPOSITORY || !isRecord(value.base)
    || value.base.ref !== "master" || !isRecord(value.base.repo) || value.base.repo.full_name !== PREVIEW_REPOSITORY
    || !Array.isArray(value.labels) || !value.labels.some((label: unknown) => isRecord(label) && label.name === "preview")
    || value.merge_commit_sha !== context.sourceSha) return err({ code: "PREVIEW_PR_CHANGED_OR_CLOSED" });
  return ok(undefined);
}

export function staticFilePath(value: unknown): Result<string, PreviewError> {
  if (typeof value !== "string" || value.length > 240 || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(value)
    || value.split("/").some(part => !part || part === "." || part === ".." || part.startsWith(".") || part.startsWith("-"))
    || !/\.(?:html|js|css|json|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|txt)$/i.test(value)
    || /^(?:api|rpc|functions|middleware|node_modules)(?:\/|$)/.test(value))
    return err({ code: "PREVIEW_STATIC_PATH_INVALID" });
  return ok(value);
}

export function validatePreviewManifest(value: unknown, context: PreviewContext): Result<PreviewManifest, PreviewError> {
  if (!isRecord(value) || value.version !== 1 || value.environment !== "PREVIEW" || value.fixtureVersion !== "fusion-preview-1"
    || value.sourceSha !== context.sourceSha || value.headSha !== context.headSha || value.pullRequest !== context.pullRequest
    || value.runId !== context.runId || value.runAttempt !== context.runAttempt
    || !isRecord(value.browser) || value.browser.desktop !== "passed" || value.browser.mobile !== "passed"
    || value.browser.applicationRequests !== 0 || value.browser.walletRequests !== 0
    || !Array.isArray(value.files) || value.files.length < 3 || value.files.length > PREVIEW_FILE_COUNT)
    return err({ code: "PREVIEW_MANIFEST_INVALID" });
  const files: PreviewFile[] = [];
  const names = new Set<string>();
  let total = 0;
  for (const file of value.files) {
    if (!isRecord(file)) return err({ code: "PREVIEW_MANIFEST_FILE_INVALID" });
    const path = staticFilePath(file.path);
    if (path.kind === "error") return path;
    if (names.has(path.value) || typeof file.size !== "number" || !Number.isSafeInteger(file.size)
      || file.size < 0 || file.size > PREVIEW_FILE_LIMIT || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256))
      return err({ code: "PREVIEW_MANIFEST_FILE_INVALID" });
    total += file.size;
    if (total > PREVIEW_TOTAL_LIMIT) return err({ code: "PREVIEW_ARTIFACT_TOO_LARGE" });
    names.add(path.value);
    files.push({ path: path.value, size: file.size, sha256: file.sha256 });
  }
  for (const required of ["index.html", "preview.js", "preview.css"])
    if (!names.has(required)) return err({ code: "PREVIEW_ENTRY_MISSING" });
  return ok({ ...context, version: 1, environment: "PREVIEW", fixtureVersion: "fusion-preview-1", files,
    browser: { desktop: "passed", mobile: "passed", applicationRequests: 0, walletRequests: 0 } });
}

/** The browser check serves only the preview's own static assets; every external host is blocked. */
export function previewRequestAllowed(origin: string, input: string, method: string, resourceType: string): boolean {
  if (method !== "GET") return false;
  try {
    const url = new URL(input);
    if (url.username || url.password || url.origin !== origin) return false;
    return !/^\/(?:api|rpc)(?:\/|$)/i.test(url.pathname)
      && !["fetch", "xhr", "websocket", "eventsource"].includes(resourceType);
  } catch { return false; }
}

/** The design's Google Fonts stylesheet. The browser check answers it with an empty stylesheet, so the check
 * never depends on Google: the font URLs Google returns vary between runners. The page renders fallback fonts. */
export function previewFontStylesheet(input: string, method: string, resourceType: string): boolean {
  try {
    const url = new URL(input);
    return method === "GET" && resourceType === "stylesheet" && url.protocol === "https:" && url.hostname === "fonts.googleapis.com"
      && !url.port && !url.username && !url.password && url.pathname === "/css2";
  } catch { return false; }
}

/** Routing is authored by the publisher, never accepted from the PR artifact. */
export function previewOutputConfiguration(): object {
  return { version: 3, routes: [
    { src: "/(.*)", headers: { "Content-Security-Policy": PREVIEW_CSP, "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer" }, continue: true },
    { src: "/(?:api|rpc)(?:/.*)?", status: 404 },
    { handle: "filesystem" },
    { src: "/(?:launch|portfolio(?:/.*)?)?", dest: "/index.html" },
  ] };
}
