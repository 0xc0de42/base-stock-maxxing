import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "../../packages/catalog-contracts/src/result.js";
import { existingAutomationBypass, FUSION_PROJECT_ID, validateCandidate, validateProject, vercelOrigin,
  type VercelBindings } from "../../scripts/ci/vercel-api.mjs";
import { automationHeaders, stagingChain, stagingConfiguration, stagingHealth } from "../../scripts/ci/vercel-staging-http.mjs";

const bindings: VercelBindings = { projectId: FUSION_PROJECT_ID, orgId: "team_example", token: "test-only-api-token" };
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
  id: "dpl_example", projectId: bindings.projectId, readyState: "READY", target: "production",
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
    { projectId: "prj_other" }, { readyState: "ERROR" }, { target: null },
    { meta: { fusionCommitSha: "b".repeat(40), fusionEnvironment: "STAGING" } },
    { meta: { fusionCommitSha: sha, fusionEnvironment: "PREVIEW" } },
    { gitSource: { sha: "b".repeat(40) } }, { url: "fusion-stg.vercel.app" },
  ]) assert.equal(validateCandidate({ ...deployment, ...changed }, bindings, sha, "STAGING").kind, "error");
});

test("preview candidates cannot be mistaken for the production-target staging candidate", () => {
  const preview = { ...deployment, target: null, meta: { fusionCommitSha: sha, fusionEnvironment: "PREVIEW" } };
  assert.equal(validateCandidate(preview, bindings, sha, "PREVIEW").kind, "ok");
  assert.equal(validateCandidate(preview, bindings, sha, "STAGING").kind, "error");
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
