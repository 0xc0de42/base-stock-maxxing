import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "../../packages/catalog-contracts/src/result.js";
import { automationHeaders, existingAutomationBypass, FUSION_PROJECT_ID, FUSION_TEAM_ID, validateCandidate, validateProject, vercelOrigin,
  type VercelBindings } from "../../scripts/ci/vercel-api.mjs";
import { deploymentReference, validatePreviewDomains } from "../../scripts/ci/vercel-deployment-policy.mjs";

const bindings: VercelBindings = { projectId: FUSION_PROJECT_ID, orgId: FUSION_TEAM_ID, token: "test-only-api-token" };
const sha = "a".repeat(40);
const origin = "https://fusion-candidate-team.vercel.app";
const automationSecret = "test-only-existing-automation-credential";
const project = {
  id: bindings.projectId, accountId: bindings.orgId, name: "fusion", rootDirectory: "frontend", framework: "nextjs",
  nodeVersion: "22.x", link: { type: "github", org: "investifi", repoId: 1488484666, repo: "base-stock-maxxing", productionBranch: "master" },
  env: [{ key: "SENSITIVE_TEST_FIXTURE", value: "must-not-be-emitted" }],
  buildCommand: "do-not-emit-custom-commands",
  protectionBypass: { [automationSecret]: { scope: "automation-bypass", createdAt: 1 } },
};
const deployment = {
  id: "dpl_example", projectId: bindings.projectId, readyState: "READY", target: null,
  url: "fusion-candidate-team.vercel.app", gitSource: { sha },
  meta: { fusionCommitSha: sha, fusionEnvironment: "PREVIEW", githubCommitSha: sha },
};

test("project diagnostics never return environment values, commands, or protection credentials", () => {
  const result = validateProject(project, bindings);
  assert.equal(result.kind, "ok");
  const output = JSON.stringify(result);
  for (const sensitive of [automationSecret, "must-not-be-emitted", "do-not-emit-custom-commands"])
    assert.equal(output.includes(sensitive), false);
  assert.equal(validateProject({ ...project, accountId: "team_other" }, bindings).kind, "error");
  assert.equal(validateProject({ ...project, rootDirectory: null }, bindings).kind, "error");
  const linked = (link: unknown) => validateProject({ ...project, link }, bindings).kind;
  const cached = { ...project.link, org: "0xc0de42" };
  assert.equal(linked(cached), "ok");
  for (const link of [cached, project.link]) {
    for (const change of [{ repoId: undefined }, { repoId: 2 }, { repo: "other" }, { org: "unknown" }])
      assert.equal(linked({ ...link, ...change }), "error");
  }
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

test("a preview binds the exact project, successful build, target, metadata and reviewed SHA", () => {
  for (const target of [null, undefined, "preview", "staging"]) {
    const result = validateCandidate({ ...deployment, target }, bindings, sha);
    assert.deepEqual(result, { kind: "ok", value: { id: "dpl_example", url: origin, sha, target: "preview" } });
  }
  for (const changed of [
    { projectId: "prj_other" }, { readyState: "ERROR" }, { target: "production" }, { target: "other-environment" }, { target: "null" }, { target: true },
    { meta: undefined }, { meta: { fusionCommitSha: "b".repeat(40), fusionEnvironment: "PREVIEW" } },
    { meta: { fusionCommitSha: sha, fusionEnvironment: "STAGING" } },
    { meta: { ...deployment.meta, githubCommitSha: "b".repeat(40) } },
    { gitSource: { sha: "b".repeat(40) } }, { url: "fusion-stg.vercel.app" },
  ]) assert.equal(validateCandidate({ ...deployment, ...changed }, bindings, sha).kind, "error");
  assert.equal(validateCandidate(deployment, { ...bindings, orgId: "team_other" }, sha).kind, "error");
  assert.equal(validateCandidate(deployment, bindings, "b".repeat(40)).kind, "error");
});

test("deployment input cannot redirect or move an automation credential to another origin", () => {
  for (const url of ["http://fusion.vercel.app", "https://fusion.vercel.app.evil.example", "https://user:pass@fusion.vercel.app",
    "https://fusion.vercel.app/?secret=1", "https://fusion.vercel.app/api/config", "https://fusion.vercel.app#fragment",
    "https://fusion.vercel.app\n"]) assert.equal(vercelOrigin(url).kind, "error");
  assert.equal(vercelOrigin(origin).kind, "ok");
  assert.deepEqual(automationHeaders(origin, `${origin}/api/config`, some(automationSecret)),
    { "x-vercel-protection-bypass": automationSecret });
  for (const destination of ["https://fusion-other.vercel.app/api/config", "https://rpc-stage.example.com", "http://fusion-candidate-team.vercel.app"])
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

test("deployment output parsing accepts CLI URL and JSON formats without trusting arbitrary origins", () => {
  assert.deepEqual(deploymentReference(`${origin}\n`), { kind: "ok", value: origin });
  assert.deepEqual(deploymentReference(JSON.stringify({ id: "dpl_example", url: origin })), { kind: "ok", value: "dpl_example" });
  assert.deepEqual(deploymentReference(JSON.stringify({ deployment: { url: origin } })), { kind: "ok", value: origin });
  for (const output of ["https://unrelated.example", JSON.stringify({ url: `${origin}/?token=secret` }), "provider diagnostic\n" + origin])
    assert.equal(deploymentReference(output).kind, "error");
});

test("a preview upload is refused while a Preview domain could move the former staging alias", () => {
  const domain = { name: "fusion-stg.vercel.app", projectId: FUSION_PROJECT_ID };
  assert.equal(validatePreviewDomains({ domains: [], pagination: { next: null } }).kind, "ok");
  assert.equal(validatePreviewDomains({ domains: [{ ...domain, name: "other.example" }], pagination: { next: null } }).kind, "ok");
  assert.equal(validatePreviewDomains({ domains: [domain], pagination: { next: null } }).kind, "error");
  assert.equal(validatePreviewDomains({ domains: [], pagination: { next: 123 } }).kind, "error");
});
