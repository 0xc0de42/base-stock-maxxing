import assert from "node:assert/strict";
import test from "node:test";
import { none, some } from "../../packages/catalog-contracts/src/result.js";
import { deploymentTargetObservation, existingAutomationBypass, FUSION_PROJECT_ID, FUSION_TEAM_ID, validateCandidate, validateCurrentStaging, validateProject, vercelOrigin,
  type VercelBindings } from "../../scripts/ci/vercel-api.mjs";
import { automationHeaders, probeStagingHttp, stagingChain, stagingConfiguration, stagingHealth } from "../../scripts/ci/vercel-staging-http.mjs";
import { deploymentReference, githubReleaseContext, observePreviewDomains, observePreviewEnvironment, rollbackAction, stagingEnvironment, validateFunctionRuntime,
  validatePreviewDomains, validatePreviewEnvironment } from "../../scripts/ci/vercel-deployment-policy.mjs";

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

test("candidate identity binds the exact project, successful build, target and reviewed SHA", () => {
  assert.equal(validateCandidate(deployment, bindings, sha, "STAGING").kind, "ok");
  for (const changed of [
    { projectId: "prj_other" }, { readyState: "ERROR" }, { target: "production" }, { target: "other-environment" }, { target: "null" },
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

test("current staging observes production or Preview while new releases require Preview API credentials", () => {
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

test("legacy staging targets normalize to Preview while each Fusion profile still requires exact release metadata", () => {
  const legacy = { ...deployment, target: "staging" };
  const result = validateCurrentStaging(legacy, bindings, deployment.id);
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") assert.equal(result.value.target, "staging");
  for (const environment of ["STAGING", "PREVIEW"] as const) {
    const reviewed = { ...legacy, meta: { fusionCommitSha: sha, fusionEnvironment: environment } };
    const candidate = validateCandidate(reviewed, bindings, sha, environment);
    assert.equal(candidate.kind, "ok");
    if (candidate.kind === "ok") assert.equal(candidate.value.target, "preview");
    for (const target of ["production", "other-environment", "null", true])
      assert.equal(validateCandidate({ ...reviewed, target }, bindings, sha, environment).kind, "error");
    assert.equal(validateCandidate({ ...reviewed, meta: undefined }, bindings, sha, environment).kind, "error");
    assert.equal(validateCandidate(reviewed, bindings, "b".repeat(40), environment).kind, "error");
    assert.equal(validateCandidate(reviewed, bindings, sha, environment === "STAGING" ? "PREVIEW" : "STAGING").kind, "error");
  }
});

test("target diagnostics distinguish JSON null from strings without exposing unknown provider data", () => {
  assert.deepEqual(deploymentTargetObservation({ target: null }), { targetType: "null", targetLabel: "null" });
  assert.deepEqual(deploymentTargetObservation({ target: "null" }), { targetType: "string", targetLabel: "string-null" });
  assert.deepEqual(deploymentTargetObservation({ target: "staging" }), { targetType: "string", targetLabel: "staging" });
  assert.deepEqual(deploymentTargetObservation({}), { targetType: "missing", targetLabel: "unspecified" });
  const unexpected = { target: "do-not-echo-provider-data" };
  assert.deepEqual(deploymentTargetObservation(unexpected), { targetType: "string", targetLabel: "other" });
  assert.equal(JSON.stringify(deploymentTargetObservation(unexpected)).includes("do-not-echo"), false);
  assert.equal(validateCurrentStaging({ ...deployment, target: "null" }, bindings, deployment.id).kind, "error");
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

test("staging readiness rejects missing configuration, HTTP wallet URLs, wrong chains, and JSON-RPC errors", () => {
  const configured = { configured: true, manifest: { chainId: 31337 }, localWalletRpc: "https://rpc-stage.example.com" };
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
      localWalletRpc: "https://rpc-stage.example.com" });
    return new Response(`sensitive upstream response: ${automationSecret}`, { status: 403 });
  });
  const result = await probeStagingHttp(origin, some(automationSecret));
  assert.deepEqual(result, { kind: "error", error: { code: "STAGING_HTTP_FAILED", status: 403, stage: "http-health" } });
  assert.equal(calls, 2);
  assert.equal(JSON.stringify(result).includes(automationSecret), false);
});

test("staging frontend bindings accept only three distinct HTTPS origins and contain no upstream credential", () => {
  const result = stagingEnvironment("https://api-stage.example.com", "https://rpc-stage.example.com");
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") {
    assert.equal(result.value.APP_ENV, "stage");
    assert.equal(result.value.ENV, "STAGING");
    assert.equal(result.value.PUBLIC_APP_ORIGIN, "https://fusion-stg.vercel.app");
    assert.equal(result.value.BACKEND_AUTH_MODE, "oidc");
    assert.equal(result.value.RPC_URL, undefined);
    assert.equal(result.value.BACKEND_SERVICE_TOKEN, undefined);
  }
  for (const backend of ["http://backend.example", "https://127.0.0.1", "https://backend.example/?key=sensitive",
    "https://user:password@backend.example", "https://rpc-stage.example.com", "https://fusion-stg.vercel.app"])
    assert.equal(stagingEnvironment(backend, "https://rpc-stage.example.com").kind, "error");
});

test("legacy Preview variables fail without exposing their values; Production-only variables are not used", () => {
  const forbidden = { key: "RPC_URL", value: "https://private.example/?key=do-not-log", target: ["preview"] };
  const result = validatePreviewEnvironment({ env: [forbidden] });
  assert.equal(result.kind, "error");
  assert.equal(JSON.stringify(result).includes("do-not-log"), false);
  assert.equal(validatePreviewEnvironment({ env: [{ ...forbidden, target: ["production"] }] }).kind, "ok");
  assert.equal(validatePreviewEnvironment({ env: [{ key: "EXPECTED_CHAIN_ID", value: "31337", target: ["preview"] }] }).kind, "ok");
});

test("candidate environment diagnostics disclose only allowlisted conflicting key names, with bounded input", () => {
  const data = { env: [
    { key: "RPC_URL", value: "https://private.example/key-do-not-log", target: ["preview"] },
    { key: "PINATA_JWT", value: "credential-do-not-log" },
    { key: "BACKEND_SERVICE_TOKEN", value: "production-credential", target: ["production"] },
    { key: "CUSTOM_PRIVATE_NAME_DO_NOT_LOG", value: "unrelated-value", target: ["preview"] },
  ] };
  const observation = observePreviewEnvironment(data);
  assert.deepEqual(observation, { kind: "ok", value: { projectVariableCount: 4, previewVariableCount: 3,
    forbiddenKeyNames: ["RPC_URL", "PINATA_JWT"], guardPassed: false } });
  for (const sensitive of ["private.example", "credential-do-not-log", "production-credential", "CUSTOM_PRIVATE_NAME_DO_NOT_LOG", "unrelated-value"])
    assert.equal(JSON.stringify(observation).includes(sensitive), false);
  assert.equal(validatePreviewEnvironment(data).kind, "error");
  assert.deepEqual(observePreviewEnvironment({ env: [] }), { kind: "ok", value: {
    projectVariableCount: 0, previewVariableCount: 0, forbiddenKeyNames: [], guardPassed: true } });
  for (const incomplete of [{}, { env: undefined }, { env: null }])
    assert.equal(observePreviewEnvironment(incomplete).kind, "error");
  assert.equal(observePreviewEnvironment({ env: Array.from({ length: 1001 }, () => ({ key: "EXPECTED_CHAIN_ID" })) }).kind, "error");
  assert.equal(observePreviewEnvironment({ env: [null] }).kind, "error");
  assert.equal(observePreviewEnvironment({ env: [...data.env, null] }).kind, "error");
});

test("candidate domain diagnostics distinguish a complete observation from an unavailable page without emitting domains", () => {
  const domains = { domains: [
    { name: "fusion-stg.vercel.app", projectId: FUSION_PROJECT_ID, gitBranch: "do-not-log-this-branch" },
    { name: "do-not-log-other-domain.example", projectId: FUSION_PROJECT_ID },
  ], pagination: { next: null } };
  const observation = observePreviewDomains(domains);
  assert.deepEqual(observation, { kind: "ok", value: {
    previewDomainCount: 2, stableAliasAutomaticAssignment: true, guardPassed: false } });
  assert.equal(JSON.stringify(observation).includes("do-not-log"), false);
  assert.equal(validatePreviewDomains(domains).kind, "error");
  assert.deepEqual(observePreviewDomains({ domains: [], pagination: { next: null } }), { kind: "ok", value: {
    previewDomainCount: 0, stableAliasAutomaticAssignment: false, guardPassed: true } });
  assert.deepEqual(observePreviewDomains({ domains: [], pagination: { next: 123 } }), {
    kind: "error", error: { code: "VERCEL_PREVIEW_DOMAINS_INCOMPLETE" } });
  assert.equal(observePreviewDomains({ domains: Array.from({ length: 101 }, () => domains.domains[0]), pagination: { next: null } }).kind, "error");
});

test("staging mutation requires the exact master push context and repository", () => {
  const context = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/master",
    GITHUB_SHA: sha, GITHUB_REPOSITORY_ID: "1488484666", GITHUB_REPOSITORY: "investifi/base-stock-maxxing" };
  assert.equal(githubReleaseContext(context, sha).kind, "ok");
  for (const changed of [{ GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_REF: "refs/heads/feat/example" },
    { GITHUB_SHA: "b".repeat(40) }, { GITHUB_REPOSITORY_ID: "2" }, { GITHUB_REPOSITORY: "other/base-stock-maxxing" }, { GITHUB_ACTIONS: undefined }])
    assert.equal(githubReleaseContext({ ...context, ...changed }, sha).kind, "error");
});

test("candidate output parsing accepts CLI URL and JSON formats without trusting arbitrary origins", () => {
  assert.deepEqual(deploymentReference(`${origin}\n`), { kind: "ok", value: origin });
  assert.deepEqual(deploymentReference(JSON.stringify({ id: "dpl_example", url: origin })), { kind: "ok", value: "dpl_example" });
  assert.deepEqual(deploymentReference(JSON.stringify({ deployment: { url: origin } })), { kind: "ok", value: origin });
  for (const output of ["https://unrelated.example", JSON.stringify({ url: `${origin}/?token=secret` }), "provider diagnostic\n" + origin])
    assert.equal(deploymentReference(output).kind, "error");
});

test("rollback restores only this candidate and never overwrites a third-party alias handover", () => {
  assert.deepEqual(rollbackAction("dpl_candidate", "dpl_candidate", "dpl_previous"), { kind: "ok", value: "restore" });
  assert.deepEqual(rollbackAction("dpl_previous", "dpl_candidate", "dpl_previous"), { kind: "ok", value: "already-previous" });
  assert.equal(rollbackAction("dpl_other", "dpl_candidate", "dpl_previous").kind, "error");
  assert.equal(rollbackAction("dpl_candidate", "dpl_candidate", "dpl_candidate").kind, "error");
});

test("prebuilt runtime and automatic domain checks prevent incompatible or prematurely activated candidates", () => {
  assert.equal(validateFunctionRuntime({ runtime: "nodejs22.x" }).kind, "ok");
  for (const runtime of ["nodejs26.x", "edge", undefined])
    assert.equal(validateFunctionRuntime({ runtime }).kind, "error");
  assert.equal(validatePreviewDomains({ domains: [], pagination: { next: null } }).kind, "ok");
  assert.equal(validatePreviewDomains({ domains: [{ name: "fusion-stg.vercel.app", projectId: FUSION_PROJECT_ID }], pagination: { next: null } }).kind, "error");
  assert.equal(validatePreviewDomains({ domains: [], pagination: { next: 123 } }).kind, "error");
});
