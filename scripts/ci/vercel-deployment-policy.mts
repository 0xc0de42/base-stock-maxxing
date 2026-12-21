import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { splitFrontend } from "../../packages/fusion-read/src/splitConfig.js";
import { FUSION_PROJECT_ID, isRecord, STAGING_ALIAS, vercelOrigin, type CheckError } from "./vercel-api.mjs";

export const VERCEL_CLI_VERSION = "69.6.0";
export const STAGING_ORIGIN = `https://${STAGING_ALIAS}`;
const FORBIDDEN_FRONTEND_KEYS = [
  "BASE_RPC_URL", "LOCAL_BASE_RPC_URL", "CLANKER_BASE_RPC_URL", "CSTOCKS_BASE_RPC_URL",
  "BASE_FORK_UPSTREAM_RPC_URL", "RPC_URL", "FUSION_DEPLOYMENT_FILE", "FUSION_BASE_FORK_FILE",
  "FUSION_IDENTITY_DIRECTORY", "DEMO_STATE_DIR", "PINATA_JWT", "CATALOG_BACKEND_URL", "BACKEND_SERVICE_TOKEN",
] as const;

/** Public runtime settings only. Upstream credentials and host file paths never enter this map. */
export function stagingEnvironment(backend: unknown, wallet: unknown): Result<Record<string, string>, CheckError> {
  if (typeof backend !== "string" || typeof wallet !== "string") return err({ code: "STAGING_ORIGINS_REQUIRED" });
  const environment: Record<string, string> = {
    ENV: "STAGING", APP_ENV: "stage", BACKEND_URL: backend, WALLET_RPC_URL: wallet,
    BACKEND_AUTH_MODE: "oidc", PUBLIC_APP_ORIGIN: STAGING_ORIGIN,
    NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN: STAGING_ORIGIN, EXPECTED_CHAIN_ID: "31337", METADATA_PUBLISHING: "0",
    RPC_MAX_IN_FLIGHT: "12", CLANKER_BATCH_MAX_COUNT: "25", CLANKER_PREPARE_TIMEOUT_MS: "45000",
    RPC_READS_PER_MINUTE: "24000", RPC_REQUEST_TIMEOUT_MS: "25000",
  };
  return splitFrontend(environment).kind === "ok" ? ok(environment) : err({ code: "STAGING_ORIGINS_INVALID" });
}

/** Prevent legacy project variables from silently making the split runtime reject its configuration. */
export function validatePreviewEnvironment(project: unknown): Result<void, CheckError> {
  if (!isRecord(project) || (project.env !== undefined && !Array.isArray(project.env)))
    return err({ code: "VERCEL_ENVIRONMENT_RESPONSE_INVALID" });
  for (const entry of project.env ?? []) {
    if (!isRecord(entry) || typeof entry.key !== "string") return err({ code: "VERCEL_ENVIRONMENT_RESPONSE_INVALID" });
    const preview = entry.target === undefined || entry.target === "preview"
      || (Array.isArray(entry.target) && entry.target.includes("preview"));
    if (preview && FORBIDDEN_FRONTEND_KEYS.some(key => key === entry.key))
      return err({ code: "VERCEL_PREVIEW_ENVIRONMENT_CONFLICT" });
  }
  return ok(undefined);
}

/** A branch-assigned Preview domain could move the stable alias during upload, before smoke checks. */
export function validatePreviewDomains(value: unknown): Result<void, CheckError> {
  if (!isRecord(value) || !Array.isArray(value.domains) || !isRecord(value.pagination)
    || (value.pagination.next !== null && value.pagination.next !== undefined))
    return err({ code: "VERCEL_PREVIEW_DOMAINS_INCOMPLETE" });
  for (const domain of value.domains) {
    if (!isRecord(domain) || domain.projectId !== FUSION_PROJECT_ID || typeof domain.name !== "string")
      return err({ code: "VERCEL_PREVIEW_DOMAIN_INVALID" });
    if (domain.name === STAGING_ALIAS) return err({ code: "STAGING_ALIAS_AUTOMATIC_PREVIEW_ASSIGNMENT" });
  }
  return ok(undefined);
}

export function githubReleaseContext(env: NodeJS.ProcessEnv, sha: string): Result<void, CheckError> {
  return /^[a-f0-9]{40}$/.test(sha) && env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_NAME === "push"
    && env.GITHUB_REF === "refs/heads/master" && env.GITHUB_SHA === sha
    && env.GITHUB_REPOSITORY === "0xc0de42/base-stock-maxxing"
    ? ok(undefined) : err({ code: "TRUSTED_MASTER_RELEASE_REQUIRED" });
}

/** CLI stdout is a URL or a structured JSON result depending on CLI interactivity. Never echo it wholesale. */
export function deploymentReference(stdout: string): Result<string, CheckError> {
  const text = stdout.trim();
  const direct = vercelOrigin(text);
  if (direct.kind === "ok") return direct;
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return err({ code: "VERCEL_DEPLOY_OUTPUT_INVALID" });
    const candidates = [value, value.deployment, value.data];
    for (const entry of candidates) {
      if (!isRecord(entry)) continue;
      if (typeof entry.id === "string" && /^dpl_[A-Za-z0-9]+$/.test(entry.id)) return ok(entry.id);
      const origin = vercelOrigin(entry.url);
      if (origin.kind === "ok") return origin;
    }
  } catch {
    // Only the typed parsing failure is exposed; stdout may contain provider details.
  }
  return err({ code: "VERCEL_DEPLOY_OUTPUT_INVALID" });
}

export function rollbackAction(current: string, candidate: string, previous: string): Result<"restore" | "already-previous", CheckError> {
  if (![current, candidate, previous].every(id => /^dpl_[A-Za-z0-9]+$/.test(id)) || candidate === previous)
    return err({ code: "VERCEL_ROLLBACK_IDENTITIES_INVALID" });
  if (current === previous) return ok("already-previous");
  if (current === candidate) return ok("restore");
  return err({ code: "STAGING_ALIAS_THIRD_PARTY_HANDOVER" });
}

export function validateFunctionRuntime(value: unknown): Result<void, CheckError> {
  return isRecord(value) && value.runtime === "nodejs22.x"
    ? ok(undefined) : err({ code: "VERCEL_FUNCTION_RUNTIME_MISMATCH" });
}
