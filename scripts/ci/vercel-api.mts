import { err, none, ok, some, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";

/** The sole Vercel project used by the current Fusion staging deployment. */
export const GITHUB_REPO_ID = 1488484666;
export const FUSION_PROJECT_ID = "prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp";
export const FUSION_TEAM_ID = "team_zlrJWICwg8sZmHkIMwlk5hKt";
export const STAGING_ALIAS = "fusion-stg.vercel.app";
export type ReleaseEnvironment = "STAGING" | "PREVIEW";
export type CheckStage = "arguments" | "bindings" | "project-read" | "project-identity"
  | "alias-before" | "deployment-read" | "deployment-identity" | "credential"
  | "http-config" | "http-health" | "http-rpc" | "http-wallet-rpc"
  | "browser-launch" | "browser-context" | "browser-routing" | "browser-navigation"
  | "browser-config" | "browser-hydration" | "browser-runtime" | "browser-close"
  | "alias-after" | "alias-stability";
export type BrowserCounts = {
  failedRequests: number; failedResponses: number; pageErrors: number; consoleErrors: number; routeFailures: number;
};
export type CheckError = {
  code: string; status?: number; stage?: CheckStage;
  viewport?: "desktop" | "mobile"; counts?: BrowserCounts;
};
export type VercelBindings = { token: string; orgId: string; projectId: string };
export type Candidate = { id: string; url: string; sha: string; environment: ReleaseEnvironment; target: "preview" };
export type CurrentStaging = { id: string; url: string; target: "production" | "preview" | "staging"; sourceSha: Option<string> };
export type DeploymentTargetObservation = {
  targetType: "missing" | "null" | "string" | "other";
  targetLabel: "unspecified" | "null" | "production" | "preview" | "staging" | "string-null" | "other";
};
export type SafeProject = {
  id: string;
  name: "fusion";
  rootDirectory: "frontend";
  framework: string | null;
  nodeVersion: string | null;
  runtimeMatchesRunner: boolean;
  productionBranch: string | null;
  githubLinked: boolean;
  buildCommandConfigured: boolean;
  installCommandConfigured: boolean;
  outputDirectoryConfigured: boolean;
  sourceFilesOutsideRootDirectory: boolean;
  automationBypassAvailable: boolean;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Emit only an allowlisted provider target label; never echo an unexpected API value. */
export function deploymentTargetObservation(value: unknown): DeploymentTargetObservation {
  const target = isRecord(value) ? value.target : undefined;
  if (target === undefined) return { targetType: "missing", targetLabel: "unspecified" };
  if (target === null) return { targetType: "null", targetLabel: "null" };
  if (target === "production" || target === "preview" || target === "staging")
    return { targetType: "string", targetLabel: target };
  if (target === "null") return { targetType: "string", targetLabel: "string-null" };
  return { targetType: typeof target === "string" ? "string" : "other", targetLabel: "other" };
}

export function readBindings(env: NodeJS.ProcessEnv): Result<VercelBindings, CheckError> {
  const token = env.VERCEL_TOKEN;
  const orgId = env.VERCEL_ORG_ID;
  const projectId = env.VERCEL_PROJECT_ID;
  if (!token || /[\r\n]/.test(token) || !orgId || !/^team_[A-Za-z0-9]+$/.test(orgId)
    || projectId !== FUSION_PROJECT_ID) return err({ code: "VERCEL_BINDINGS_INVALID" });
  return ok({ token, orgId, projectId });
}

/** Accept one HTTPS Vercel origin; never forward credentials to an arbitrary URL. */
export function vercelOrigin(input: unknown): Result<string, CheckError> {
  if (typeof input !== "string" || input.trim() !== input) return err({ code: "CANDIDATE_URL_INVALID" });
  try {
    const url = new URL(input.startsWith("https://") ? input : `https://${input}`);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash
      || url.pathname !== "/" || !/^[a-z0-9][a-z0-9-]*\.vercel\.app$/.test(url.hostname))
      return err({ code: "CANDIDATE_URL_INVALID" });
    return ok(url.origin);
  } catch {
    return err({ code: "CANDIDATE_URL_INVALID" });
  }
}

/** Holds an existing project credential in memory; never stringify the result. */
export function existingAutomationBypass(project: unknown, now = Date.now()): Option<string> {
  if (!isRecord(project) || !isRecord(project.protectionBypass)) return none();
  for (const [secret, entry] of Object.entries(project.protectionBypass)) {
    if (!isRecord(entry) || entry.scope !== "automation-bypass"
      || !/^[\x21-\x7e]{16,4096}$/.test(secret)) continue;
    if (typeof entry.expiresAt === "number" && entry.expiresAt <= now) continue;
    return some(secret);
  }
  return none();
}

export function validateProject(value: unknown, bindings: VercelBindings): Result<SafeProject, CheckError> {
  if (!isRecord(value) || value.id !== bindings.projectId || value.accountId !== bindings.orgId)
    return err({ code: "VERCEL_PROJECT_IDENTITY_MISMATCH" });
  const link = value.link;
  if (value.name !== "fusion" || value.rootDirectory !== "frontend")
    return err({ code: "VERCEL_PROJECT_CONFIGURATION_DRIFT" });
  // Vercel may retain the old owner label after a transfer. Verify the immutable
  // repository ID against the same ID required from the investifi workflow.
  // An unlinked manual project has no Git metadata to validate.
  if (link !== undefined && link !== null && (!isRecord(link) || link.type !== "github"
    || link.repoId !== GITHUB_REPO_ID || link.repo !== "base-stock-maxxing"
    || (link.org !== "investifi" && link.org !== "0xc0de42")))
    return err({ code: "VERCEL_GITHUB_REPOSITORY_MISMATCH" });
  const framework = typeof value.framework === "string" && /^[a-z0-9-]{1,64}$/.test(value.framework) ? value.framework : null;
  const nodeVersion = typeof value.nodeVersion === "string" && /^\d{1,2}\.x$/.test(value.nodeVersion) ? value.nodeVersion : null;
  const productionBranch = isRecord(link) && typeof link.productionBranch === "string"
    && /^[A-Za-z0-9_./-]{1,255}$/.test(link.productionBranch) ? link.productionBranch : null;
  return ok({
    id: bindings.projectId, name: "fusion", rootDirectory: "frontend", framework,
    nodeVersion, runtimeMatchesRunner: nodeVersion === "22.x", productionBranch, githubLinked: isRecord(link),
    buildCommandConfigured: typeof value.buildCommand === "string" && value.buildCommand.length > 0,
    installCommandConfigured: typeof value.installCommand === "string" && value.installCommand.length > 0,
    outputDirectoryConfigured: typeof value.outputDirectory === "string" && value.outputDirectory.length > 0,
    sourceFilesOutsideRootDirectory: value.sourceFilesOutsideRootDirectory === true,
    automationBypassAvailable: existingAutomationBypass(value).kind === "some",
  });
}

export function validateCandidate(
  value: unknown, bindings: VercelBindings, expectedSha: string, environment: ReleaseEnvironment,
): Result<Candidate, CheckError> {
  if (bindings.projectId !== FUSION_PROJECT_ID || bindings.orgId !== FUSION_TEAM_ID)
    return err({ code: "VERCEL_STAGING_IDENTITY_MISMATCH" });
  if (!/^[a-f0-9]{40}$/.test(expectedSha)) return err({ code: "EXPECTED_COMMIT_INVALID" });
  if (!isRecord(value) || typeof value.id !== "string" || !/^dpl_[A-Za-z0-9]+$/.test(value.id))
    return err({ code: "VERCEL_DEPLOYMENT_RESPONSE_INVALID" });
  const projectId = typeof value.projectId === "string" ? value.projectId
    : isRecord(value.project) ? value.project.id : undefined;
  if (projectId !== bindings.projectId) return err({ code: "VERCEL_DEPLOYMENT_PROJECT_MISMATCH" });
  if (value.readyState !== "READY") return err({ code: "VERCEL_DEPLOYMENT_NOT_READY" });
  // The deployment API's legacy "staging" label also represents Preview. The
  // running alias and its verified Preview OIDC identity confirmed this
  // representation. Production and custom targets are rejected.
  if (value.target !== null && value.target !== undefined && value.target !== "preview" && value.target !== "staging")
    return err({ code: "VERCEL_DEPLOYMENT_TARGET_MISMATCH" });
  const meta = value.meta;
  if (!isRecord(meta) || meta.fusionCommitSha !== expectedSha || meta.fusionEnvironment !== environment)
    return err({ code: "VERCEL_DEPLOYMENT_METADATA_MISMATCH" });
  for (const field of ["githubCommitSha", "gitCommitSha"]) {
    if (typeof meta[field] === "string" && meta[field] !== expectedSha)
      return err({ code: "VERCEL_DEPLOYMENT_COMMIT_MISMATCH" });
  }
  if (isRecord(value.gitSource) && typeof value.gitSource.sha === "string" && value.gitSource.sha !== expectedSha)
    return err({ code: "VERCEL_DEPLOYMENT_COMMIT_MISMATCH" });
  const origin = vercelOrigin(value.url);
  if (origin.kind === "error") return origin;
  if (new URL(origin.value).hostname === STAGING_ALIAS) return err({ code: "MUTABLE_ALIAS_IS_NOT_CANDIDATE" });
  return ok({ id: value.id, url: origin.value, sha: expectedSha, environment, target: "preview" });
}

/** Baseline observation only: this does not attest that a reviewed release commit was deployed. */
export function validateCurrentStaging(
  value: unknown, bindings: VercelBindings, aliasDeploymentId: string,
): Result<CurrentStaging, CheckError> {
  if (bindings.projectId !== FUSION_PROJECT_ID || bindings.orgId !== FUSION_TEAM_ID)
    return err({ code: "VERCEL_STAGING_IDENTITY_MISMATCH" });
  if (!/^dpl_[A-Za-z0-9]+$/.test(aliasDeploymentId) || !isRecord(value) || value.id !== aliasDeploymentId)
    return err({ code: "STAGING_ALIAS_DEPLOYMENT_MISMATCH" });
  const projectId = typeof value.projectId === "string" ? value.projectId
    : isRecord(value.project) ? value.project.id : undefined;
  if (projectId !== bindings.projectId) return err({ code: "VERCEL_DEPLOYMENT_PROJECT_MISMATCH" });
  // Team ownership is established by validateProject and the team-scoped alias/deployment reads.
  if (value.readyState !== "READY") return err({ code: "VERCEL_DEPLOYMENT_NOT_READY" });
  // The deployment API also documents legacy "staging" targets. Observe that exact
  // label without claiming that it proves the Preview OIDC contract of new releases.
  let target: CurrentStaging["target"];
  if (value.target === "production") target = "production";
  else if (value.target === "staging") target = "staging";
  else if (value.target === null || value.target === undefined || value.target === "preview") target = "preview";
  else return err({ code: "VERCEL_DEPLOYMENT_TARGET_MISMATCH" });
  const origin = vercelOrigin(value.url);
  if (origin.kind === "error") return origin;
  const reported: unknown[] = [];
  if (isRecord(value.meta)) reported.push(value.meta.fusionCommitSha, value.meta.githubCommitSha, value.meta.gitCommitSha);
  if (isRecord(value.gitSource)) reported.push(value.gitSource.sha);
  const sourceShas = reported.filter((sha): sha is string => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha));
  const sourceSha = sourceShas[0];
  if (sourceSha !== undefined && sourceShas.some(sha => sha !== sourceSha))
    return err({ code: "VERCEL_DEPLOYMENT_COMMIT_METADATA_CONFLICT" });
  return ok({ id: aliasDeploymentId, url: `https://${STAGING_ALIAS}`, target,
    sourceSha: sourceSha === undefined ? none() : some(sourceSha) });
}

/** GET-only client. Never log response bodies: project payloads contain secret values. */
export class VercelReader {
  constructor(private readonly bindings: VercelBindings) {}

  project(): Promise<Result<unknown, CheckError>> {
    return this.get(`/v9/projects/${this.bindings.projectId}`);
  }

  previewDomains(): Promise<Result<unknown, CheckError>> {
    return this.get(`/v9/projects/${this.bindings.projectId}/domains`, { target: "preview", limit: "100" });
  }

  deployment(idOrUrl: string): Promise<Result<unknown, CheckError>> {
    if (/^dpl_[A-Za-z0-9]+$/.test(idOrUrl)) return this.get(`/v13/deployments/${idOrUrl}`, { withGitRepoInfo: "true" });
    const origin = vercelOrigin(idOrUrl);
    if (origin.kind === "error") return Promise.resolve(origin);
    return this.get(`/v13/deployments/${new URL(origin.value).hostname}`, { withGitRepoInfo: "true" });
  }

  async stagingAlias(): Promise<Result<{ alias: string; deploymentId: string }, CheckError>> {
    const response = await this.get(`/v4/aliases/${STAGING_ALIAS}`, { projectId: this.bindings.projectId });
    if (response.kind === "error") return response;
    const value = response.value;
    if (!isRecord(value) || value.alias !== STAGING_ALIAS || value.projectId !== this.bindings.projectId
      || typeof value.deploymentId !== "string" || !/^dpl_[A-Za-z0-9]+$/.test(value.deploymentId)
      || (value.redirect !== undefined && value.redirect !== null && value.redirect !== ""))
      return err({ code: "STAGING_ALIAS_IDENTITY_INVALID" });
    return ok({ alias: STAGING_ALIAS, deploymentId: value.deploymentId });
  }

  async assertNoPendingDeployments(): Promise<Result<void, CheckError>> {
    // One result is enough to refuse a handover; using one state per request avoids undocumented comma semantics.
    for (const state of ["INITIALIZING", "QUEUED", "BUILDING"]) {
      const response = await this.get("/v7/deployments", { projectId: this.bindings.projectId, state, limit: "1" });
      if (response.kind === "error") return response;
      if (!isRecord(response.value) || !Array.isArray(response.value.deployments))
        return err({ code: "VERCEL_DEPLOYMENT_LIST_INVALID" });
      if (response.value.deployments.length) return err({ code: "VERCEL_DEPLOYMENT_IN_PROGRESS" });
    }
    return ok(undefined);
  }

  private async get(path: string, query: Record<string, string> = {}): Promise<Result<unknown, CheckError>> {
    const url = new URL(path, "https://api.vercel.com");
    url.search = new URLSearchParams({ ...query, teamId: this.bindings.orgId }).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(url, {
        method: "GET", redirect: "error", signal: controller.signal,
        headers: { authorization: `Bearer ${this.bindings.token}`, accept: "application/json" },
      });
      if (!response.ok) return err({ code: "VERCEL_API_HTTP_ERROR", status: response.status });
      const data: unknown = await response.json();
      return ok(data);
    } catch {
      return err({ code: "VERCEL_API_REQUEST_FAILED" });
    } finally {
      clearTimeout(timer);
    }
  }
}
