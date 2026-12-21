import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "../../packages/catalog-contracts/src/result.js";
import { existingAutomationBypass, FUSION_PROJECT_ID, FUSION_TEAM_ID, validateCandidate, validateCurrentStaging, validateProject, vercelOrigin,
  type VercelBindings } from "../../scripts/ci/vercel-api.mjs";
import { automationHeaders, probeStagingHttp, stagingChain, stagingConfiguration, stagingHealth } from "../../scripts/ci/vercel-staging-http.mjs";

const bindings: VercelBindings = { projectId: FUSION_PROJECT_ID, orgId: FUSION_TEAM_ID, token: "test-only-api-token" };
const sha = "a".repeat(40);
const origin = "https://fusion-candidate-team.vercel.app";
const automationSecret = "test-only-existing-automation-credential";
const project = {
  id: bindings.projectId, accountId: bindings.orgId, name: "fusion", rootDirectory: "frontend", framework: "nextjs",
  nodeVersion: "22.x", link: { type: "github", org: "0xc0de42", repo: "base-stock-maxxing", productionBranch: "master" },
  env: [{ key: "SENSITIVE_TEST_FIXTURE", value: "must-not-be-emitted" }],
  buildCommand: "do-not-emit-custom-commands",
  protectionBypass: { [automationSecret]: { scope: "automation-bypass", createdAt: 1 } },
};
const deployment = {
  id: "dpl_example", projectId: bindings.projectId, readyState: "READY", target: null,
  url: "fusion-candidate-team.vercel.app", gitSource: { sha },
  meta: { fusionCommitSha: sha, fusionEnvironment: "STAGING", githubCommitSha: sha },
};

test("project diagnostics never return environment values, commands, or protection credentials", () => {
  const result = validateProject(project, bindings);
  assert.equal(result.kind, "ok");
  const output = JSON.stringify(result);
  for (const sensitive of [automationSecret, "must-not-be-emitted", "do-not-emit-custom-commands"])
    assert.equal(output.includes(sensitive), false);
  assert.equal(validateProject({ ...project, accountId: "team_other" }, bindings).kind, "error");
  assert.equal(validateProject({ ...project, rootDirectory: null }, bindings).kind, "error");
});

test("manual project settings are reported without assuming unverified Node or Git defaults", () => {
  const result = validateProject({ ...project, nodeVersion: "24.x", framework: null, link: null }, bindings);
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") {
    assert.equal(result.value.nodeVersion, "24.x");
    assert.equal(result.value.runtimeMatchesRunner, false);
    assert.equal(result.value.githubLinked, false);
    assert.equal(result.value.productionBranch, null);
  }
  assert.equal(validateProject({ ...project, link: { ...project.link, repo: "other-repository" } }, bindings).kind, "error");
});

test("candidate identity binds the exact project, successful build, target and reviewed SHA", () => {
  assert.equal(validateCandidate(deployment, bindings, sha, "STAGING").kind, "ok");
  for (const changed of [
    { projectId: "prj_other" }, { readyState: "ERROR" }, { target: "production" },
    { meta: { fusionCommitSha: "b".repeat(40), fusionEnvironment: "STAGING" } },
    { meta: { fusionCommitSha: sha, fusionEnvironment: "PREVIEW" } },
    { gitSource: { sha: "b".repeat(40) } }, { url: "fusion-stg.vercel.app" },
  ]) assert.equal(validateCandidate({ ...deployment, ...changed }, bindings, sha, "STAGING").kind, "error");
  assert.equal(validateCandidate(deployment, { ...bindings, orgId: "team_other" }, sha, "STAGING").kind, "error");
});

test("application Preview and staging use Vercel Preview while remaining distinct by exact environment metadata", () => {
  const preview = { ...deployment, target: null, meta: { fusionCommitSha: sha, fusionEnvironment: "PREVIEW" } };
  assert.equal(validateCandidate(preview, bindings, sha, "PREVIEW").kind, "ok");
  assert.equal(validateCandidate(preview, bindings, sha, "STAGING").kind, "error");
  assert.equal(validateCandidate(deployment, bindings, sha, "PREVIEW").kind, "error");
  assert.equal(validateCandidate({ ...preview, target: "production" }, bindings, sha, "PREVIEW").kind, "error");
});

test("current staging binds the known team, exact alias deployment, project, ready state and supported target", () => {
  const currentBindings = { ...bindings, orgId: FUSION_TEAM_ID };
  const manual = { ...deployment, target: "production", meta: undefined, gitSource: undefined };
  assert.deepEqual(validateCurrentStaging(manual, currentBindings, deployment.id), {
    kind: "ok", value: { id: deployment.id, url: "https://fusion-stg.vercel.app", target: "production", sourceSha: none() },
  });
  for (const changed of [
    { id: "dpl_other" }, { projectId: "prj_other" }, { readyState: "BUILDING" }, { target: "other-environment" },
    { url: "https://unrelated.example" },
  ]) assert.equal(validateCurrentStaging({ ...manual, ...changed }, currentBindings, deployment.id).kind, "error");
  assert.equal(validateCurrentStaging(manual, { ...bindings, orgId: "team_other" }, deployment.id).kind, "error");
  assert.equal(validateCurrentStaging(manual, currentBindings, "dpl_changedAlias").kind, "error");
  // Observing a manual baseline must not make it a valid reviewed release candidate.
  assert.equal(validateCandidate(manual, currentBindings, sha, "STAGING").kind, "error");
});

test("current staging observes production or Preview while new releases require Preview gateway credentials", () => {
  const currentBindings = { ...bindings, orgId: FUSION_TEAM_ID };
  for (const target of [null, undefined, "preview"]) {
    const preview = { ...deployment, target };
    const result = validateCurrentStaging(preview, currentBindings, deployment.id);
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.equal(result.value.target, "preview");
    assert.equal(validateCandidate(preview, currentBindings, sha, "STAGING").kind, "ok");
  }
  assert.equal(validateCurrentStaging({ ...deployment, target: "production" }, currentBindings, deployment.id).kind, "ok");
  assert.equal(validateCandidate({ ...deployment, target: "production" }, currentBindings, sha, "STAGING").kind, "error");
});

test("a current baseline reports only a complete API-provided source SHA and rejects conflicting metadata", () => {
  const currentBindings = { ...bindings, orgId: FUSION_TEAM_ID };
  const manual = { ...deployment, meta: undefined, gitSource: undefined };
  for (const metadata of [{}, { githubCommitSha: "d1adc1a" }, { fusionCommitSha: "unsafe\nmetadata" }]) {
    const result = validateCurrentStaging({ ...manual, meta: metadata }, currentBindings, deployment.id);
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.deepEqual(result.value.sourceSha, none());
    assert.equal(JSON.stringify(result).includes("unsafe"), false);
  }
  for (const metadata of [{ meta: { githubCommitSha: sha } }, { gitSource: { sha } }]) {
    const result = validateCurrentStaging({ ...manual, ...metadata }, currentBindings, deployment.id);
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.deepEqual(result.value.sourceSha, some(sha));
  }
  assert.equal(validateCurrentStaging({ ...manual,
    meta: { fusionCommitSha: sha, githubCommitSha: "b".repeat(40) },
  }, currentBindings, deployment.id).kind, "error");
});

test("deployment input cannot redirect or move an automation credential to another origin", () => {
  for (const url of ["http://fusion.vercel.app", "https://fusion.vercel.app.evil.example", "https://user:pass@fusion.vercel.app",
    "https://fusion.vercel.app/?secret=1", "https://fusion.vercel.app/api/config", "https://fusion.vercel.app#fragment",
    "https://fusion.vercel.app\n"]) assert.equal(vercelOrigin(url).kind, "error");
  assert.equal(vercelOrigin(origin).kind, "ok");
  assert.deepEqual(automationHeaders(origin, `${origin}/api/config`, some(automationSecret)),
    { "x-vercel-protection-bypass": automationSecret });
  for (const destination of ["https://fusion-other.vercel.app/api/config", "https://wallet.trycloudflare.com", "http://fusion-candidate-team.vercel.app"])
    assert.deepEqual(automationHeaders(origin, destination, some(automationSecret)), {});
  assert.deepEqual(automationHeaders(origin, `${origin}/api/config`, none()), {});
  assert.deepEqual(automationHeaders(origin, "invalid request URL", some(automationSecret)), {});
});

test("only an existing, unexpired automation credential is accepted", () => {
  assert.equal(existingAutomationBypass(project).kind, "some");
  assert.equal(existingAutomationBypass({ protectionBypass: {
    [automationSecret]: { scope: "shareable-link" },
  } }).kind, "none");
  assert.equal(existingAutomationBypass({ protectionBypass: {
    [automationSecret]: { scope: "automation-bypass", expiresAt: 9 },
  } }, 10).kind, "none");
});

test("staging readiness rejects missing configuration, HTTP wallet URLs, wrong chains, and JSON-RPC errors", () => {
  const configured = { configured: true, manifest: { chainId: 31337 }, localWalletRpc: "https://wallet.trycloudflare.com" };
  assert.equal(stagingConfiguration(configured).kind, "ok");
  for (const changed of [{ configured: false }, { manifest: { chainId: 8453 } }, { localWalletRpc: undefined },
    { localWalletRpc: "http://52.194.117.1:8545" }])
    assert.equal(stagingConfiguration({ ...configured, ...changed }).kind, "error");
  assert.equal(stagingHealth({ status: "ok", catalogProtocolVersion: 1 }).kind, "ok");
  assert.equal(stagingHealth({ status: "unavailable", code: "FORK_UNAVAILABLE" }).kind, "error");
  assert.equal(stagingChain({ jsonrpc: "2.0", id: 1, result: "0x7a69" }).kind, "ok");
  assert.equal(stagingChain({ jsonrpc: "2.0", id: 1, result: "0x2105" }).kind, "error");
  assert.equal(stagingChain({ jsonrpc: "2.0", id: 1, error: { code: -32603 } }).kind, "error");
});

test("HTTP diagnostic failures identify the component and status without returning response bodies or credentials", async context => {
  let calls = 0;
  context.mock.method(globalThis, "fetch", async (): Promise<Response> => {
    calls += 1;
    if (calls === 1) return Response.json({ configured: true, manifest: { chainId: 31337 },
      localWalletRpc: "https://wallet.trycloudflare.com" });
    return new Response(`sensitive upstream response: ${automationSecret}`, { status: 403 });
  });
  const result = await probeStagingHttp(origin, some(automationSecret));
  assert.deepEqual(result, { kind: "error", error: { code: "STAGING_HTTP_FAILED", status: 403, stage: "http-health" } });
  assert.equal(calls, 2);
  assert.equal(JSON.stringify(result).includes(automationSecret), false);
});
