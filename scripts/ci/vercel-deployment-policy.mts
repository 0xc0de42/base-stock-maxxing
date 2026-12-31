import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { FUSION_PROJECT_ID, isRecord, STAGING_ALIAS, vercelOrigin, type CheckError } from "./vercel-api.mjs";

/** A branch-assigned Preview domain could move the stable alias during a preview upload. */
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
