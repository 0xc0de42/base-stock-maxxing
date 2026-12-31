import { err, none, ok, some, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";

/** The sole Vercel project. It publishes pull request previews; staging runs on Lightsail. */
export const GITHUB_REPO_ID = 1488484666;
export const FUSION_PROJECT_ID = "prj_6tdL8I7iKYXqXnfEOxu42k1k0SWp";
export const FUSION_TEAM_ID = "team_zlrJWICwg8sZmHkIMwlk5hKt";
/** The former staging address. A preview must never move it. */
export const STAGING_ALIAS = "fusion-stg.vercel.app";
export type CheckError = { code: string; status?: number };
export type VercelBindings = { token: string; orgId: string; projectId: string };
export type Candidate = { id: string; url: string; sha: string; target: "preview" };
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

/** Origin-scoped headers only. No bypass cookie, query parameter, or redirect forwarding. */
export function automationHeaders(origin: string, requestUrl: string, secret: Option<string>): Record<string, string> {
  try {
    if (secret.kind === "some" && new URL(requestUrl).origin === origin)
      return { "x-vercel-protection-bypass": secret.value };
  } catch {
    // An invalid address receives no credential.
  }
  return {};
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
  value: unknown, bindings: VercelBindings, expectedSha: string,
): Result<Candidate, CheckError> {
  if (bindings.projectId !== FUSION_PROJECT_ID || bindings.orgId !== FUSION_TEAM_ID)
    return err({ code: "VERCEL_IDENTITY_MISMATCH" });
  if (!/^[a-f0-9]{40}$/.test(expectedSha)) return err({ code: "EXPECTED_COMMIT_INVALID" });
  if (!isRecord(value) || typeof value.id !== "string" || !/^dpl_[A-Za-z0-9]+$/.test(value.id))
    return err({ code: "VERCEL_DEPLOYMENT_RESPONSE_INVALID" });
  const projectId = typeof value.projectId === "string" ? value.projectId
    : isRecord(value.project) ? value.project.id : undefined;
  if (projectId !== bindings.projectId) return err({ code: "VERCEL_DEPLOYMENT_PROJECT_MISMATCH" });
  if (value.readyState !== "READY") return err({ code: "VERCEL_DEPLOYMENT_NOT_READY" });
  // The deployment API's legacy "staging" label also represents Preview.
  // Production and custom targets are rejected.
  if (value.target !== null && value.target !== undefined && value.target !== "preview" && value.target !== "staging")
    return err({ code: "VERCEL_DEPLOYMENT_TARGET_MISMATCH" });
  const meta = value.meta;
  if (!isRecord(meta) || meta.fusionCommitSha !== expectedSha || meta.fusionEnvironment !== "PREVIEW")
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
  return ok({ id: value.id, url: origin.value, sha: expectedSha, target: "preview" });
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
