import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileDigest, preparePreviewOutput, previewFiles, readPreviewArtifact } from "../../scripts/ci/preview-artifact.mjs";
import { PREVIEW_CSP, PREVIEW_REPOSITORY, previewContext, previewFontStylesheet, previewOutputConfiguration, previewRequestAllowed,
  previewUploadDiagnostic, staticFilePath, validateCurrentPullRequest, validatePreviewManifest, type PreviewContext } from "../../scripts/ci/preview-policy.mjs";

const sha = "a".repeat(40), head = "b".repeat(40);
const context: PreviewContext = { sourceSha: sha, headSha: head, pullRequest: 2, runId: "12345", runAttempt: "1" };
const environment = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: PREVIEW_REPOSITORY, GITHUB_REPOSITORY_ID: "1488484666", GITHUB_EVENT_NAME: "pull_request",
  GITHUB_REF: "refs/pull/2/merge", GITHUB_SHA: sha, GITHUB_RUN_ID: context.runId, GITHUB_RUN_ATTEMPT: "1" };
const pullRequest = { number: 2, state: "open", labels: [{ name: "preview" }], merge_commit_sha: sha,
  head: { sha: head, repo: { full_name: PREVIEW_REPOSITORY } }, base: { ref: "master", repo: { full_name: PREVIEW_REPOSITORY } } };

test("failed preview uploads report only the last CLI phase and an allowlisted reason", () => {
  const project = "Vercel CLI 69.6.0\nRetrieving project…\n";
  const deploy = project + "Deploying private-team/private-project\n";
  const privateText = "user@example.test https://private.example.test/?token=secret";
  assert.deepEqual(previewUploadDiagnostic(project + "Error: Could not retrieve Project Settings. " + privateText),
    { stage: "project-read", reason: "project-settings" });
  assert.deepEqual(previewUploadDiagnostic(project + "Error: This directory links to a project in a different team."),
    { stage: "project-read", reason: "team-mismatch" });
  for (const [message, reason] of [
    ["Error: Git author user@example.test must have access to the team private-team on Vercel to create deployments.", "git-author"],
    ["✗ Can't build deployment dpl_private. The commit author doesn't have access to this team.", "git-author"],
    ["✗ You do not have access to the specified team.", "access-denied"],
    ["\x1b[31mError:\x1b[0m Could not access the linked GitHub repository private/name.", "repository"],
    ["✗ Cannot find the Git commit at " + sha, "git-reference"],
    ["Error: No prebuilt output found in \".vercel/output\".", "prebuilt-output"],
    ["✗ Your Team exceeded our fair use limits and has been blocked.", "team-blocked"],
    ["✗ You have been creating deployments at a very fast pace. Please slow down.", "deployment-limit"],
    ["Error: Unrecognized provider response", "unclassified"],
  ]) {
    assert.deepEqual(previewUploadDiagnostic(deploy + message + "\n" + privateText), { stage: "deploy", reason });
  }
  assert.deepEqual(previewUploadDiagnostic("Warning: Forbidden\n" + privateText), { stage: "cli", reason: "unclassified" });
  assert.deepEqual(previewUploadDiagnostic(""), { stage: "cli", reason: "unclassified" });
});

test("PR preview identity binds the tested merge, feature head, same repository and current open PR", () => {
  const request = { number: 2, action: "labeled", label: { name: "preview" }, pull_request: pullRequest };
  assert.deepEqual(previewContext(environment, request), { kind: "ok", value: context });
  for (const change of [{ action: "synchronize" }, { action: "unlabeled" }, { label: { name: "other" } }, { label: null }])
    assert.equal(previewContext(environment, { ...request, ...change }).kind, "error");
  assert.equal(validateCurrentPullRequest(pullRequest, context).kind, "ok");
  for (const changed of [{ state: "closed" }, { labels: [] }, { labels: [{ name: "other" }] }, { merge_commit_sha: "c".repeat(40) },
    { head: { ...pullRequest.head, sha: "c".repeat(40) } },
    { head: { ...pullRequest.head, repo: { full_name: "fork/base-stock-maxxing" } } },
    { base: { ...pullRequest.base, ref: "other" } }]) {
    assert.equal(validateCurrentPullRequest({ ...pullRequest, ...changed }, context).kind, "error");
  }
  for (const changed of [{ GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_EVENT_NAME: "push" }, { GITHUB_REF: "refs/heads/master" }, { GITHUB_ACTIONS: undefined },
    { GITHUB_SHA: "abc" }, { GITHUB_REPOSITORY_ID: "2" }, { GITHUB_REPOSITORY: "0xc0de42/base-stock-maxxing" }, { GITHUB_REPOSITORY: "fork/base-stock-maxxing" }])
    assert.equal(previewContext({ ...environment, ...changed }, request).kind, "error");
  assert.equal(previewContext(environment, { ...request, pull_request: { ...pullRequest,
    head: { ...pullRequest.head, repo: { full_name: "fork/base-stock-maxxing" } } } }).kind, "error");
});

test("preview network policy serves only static assets and rejects every external host, application service and wallet endpoint", () => {
  const origin = "http://127.0.0.1:12345";
  assert.equal(previewRequestAllowed(origin, `${origin}/preview.js`, "GET", "script"), true);
  assert.equal(previewRequestAllowed(origin, `${origin}/cstocks/icon.png`, "GET", "image"), true);
  assert.equal(previewRequestAllowed(origin, "https://fonts.googleapis.com/css2?family=Archivo", "GET", "stylesheet"), false);
  assert.equal(previewRequestAllowed(origin, "https://fonts.gstatic.com/s/archivo/v20/example.woff2", "GET", "font"), false);
  for (const [url, method, type] of [
    [`${origin}/api/config`, "GET", "fetch"], [`${origin}/rpc`, "POST", "fetch"], [`${origin}/data`, "GET", "xhr"],
    ["https://base-mainnet.g.alchemy.com/v2/key", "POST", "fetch"], ["https://rpc-stage.example.com", "POST", "fetch"],
    ["https://fonts.googleapis.com.evil.example/css2", "GET", "stylesheet"],
    ["https://fonts.googleapis.com/css2", "POST", "fetch"], ["https://fonts.gstatic.com/s/archivo/v20/example.woff2?data=private", "GET", "font"],
    ["wss://example.test/stream", "GET", "websocket"], ["https://other.example/icon.png", "GET", "image"],
  ]) assert.equal(previewRequestAllowed(origin, url, method, type), false);
});

test("only the Google Fonts stylesheet is stubbed, so the check never depends on Google", () => {
  assert.equal(previewFontStylesheet("https://fonts.googleapis.com/css2?family=Archivo&display=swap", "GET", "stylesheet"), true);
  for (const [url, method, type] of [
    ["https://fonts.googleapis.com/css2", "POST", "stylesheet"], ["https://fonts.googleapis.com/css2", "GET", "fetch"],
    ["https://fonts.googleapis.com/css", "GET", "stylesheet"], ["http://fonts.googleapis.com/css2", "GET", "stylesheet"],
    ["https://fonts.googleapis.com.evil.example/css2", "GET", "stylesheet"], ["https://fonts.gstatic.com/s/archivo/v20/a.woff2", "GET", "font"],
    ["not a url", "GET", "stylesheet"],
  ]) assert.equal(previewFontStylesheet(url, method, type), false);
});

test("static preview paths and routing cannot introduce functions, secrets, external rewrites or traversal", () => {
  for (const name of ["index.html", "preview.js", "cstocks/image.png", "fonts/archivo.woff2"])
    assert.equal(staticFilePath(name).kind, "ok");
  for (const name of ["../secret.json", "/etc/passwd", "nested/../../config.json", "a\\b.js", ".env", "api/config.json",
    "functions/index.func/handler.js", "node_modules/a.js", ".vercel/output/config.json", "x/../y.js", "a/b?.js"])
    assert.equal(staticFilePath(name).kind, "error");
  assert.match(PREVIEW_CSP, /connect-src 'none'/);
  const config = JSON.stringify(previewOutputConfiguration());
  assert.equal(config.includes('"version":3'), true);
  assert.equal(config.includes('"dest":"https:'), false);
  assert.equal(config.includes("middlewarePath"), false);
});

test("preview artifact validation detects tampering and symlinks before publication, preserving only verified bytes", async t => {
  const directory = await mkdtemp(join(tmpdir(), "fusion-preview-test-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const artifact = join(directory, "artifact"), staticDirectory = join(artifact, "static");
  await mkdir(staticDirectory, { recursive: true });
  const files = [
    { path: "index.html", content: "<!doctype html><title>Fixture</title>" },
    { path: "preview.js", content: "globalThis.__fixture = true;" },
    { path: "preview.css", content: "body { color: white; }" },
  ];
  for (const file of files) await writeFile(join(staticDirectory, file.path), file.content);
  const entries = files.map(file => ({ path: file.path, size: Buffer.byteLength(file.content), sha256: fileDigest(Buffer.from(file.content)) }));
  const manifest = { ...context, version: 1, environment: "PREVIEW", fixtureVersion: "fusion-preview-1", files: entries,
    browser: { desktop: "passed", mobile: "passed", applicationRequests: 0, walletRequests: 0 } };
  await writeFile(join(artifact, "preview-manifest.json"), JSON.stringify(manifest));
  const verified = await readPreviewArtifact(artifact, context);
  assert.equal(verified.kind, "ok");
  if (verified.kind === "ok") {
    const output = join(directory, "publication");
    assert.equal((await preparePreviewOutput(artifact, output, verified.value)).kind, "ok");
    assert.equal(await readFile(join(output, ".vercel/output/static/preview.js"), "utf8"), files[1].content);
    assert.deepEqual(JSON.parse(await readFile(join(output, ".vercel/output/config.json"), "utf8")), previewOutputConfiguration());
  }
  assert.equal(validatePreviewManifest({ ...manifest, headSha: sha }, context).kind, "error");
  assert.equal(validatePreviewManifest({ ...manifest, browser: { ...manifest.browser, walletRequests: 1 } }, context).kind, "error");
  await writeFile(join(staticDirectory, "preview.js"), "changed");
  assert.equal((await readPreviewArtifact(artifact, context)).kind, "error");
  await symlink(join(staticDirectory, "preview.css"), join(staticDirectory, "linked.css"));
  assert.equal((await previewFiles(staticDirectory)).kind, "error");
});
