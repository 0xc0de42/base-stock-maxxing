/**
 * The staging service credential. The host writes one file for the active release and mounts it read-only
 * into the frontend and Fusion. Both read it on every request, so a rotation needs no reload.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";

/** The release directory name on the host. */
export const releaseIdSchema = z.string().regex(/^[a-f0-9]{40}-(?:anvil-)?[1-9]\d*-[1-9]\d*$/);

const FIELDS = ["environment", "release", "expires", "token"] as const;
const schema = z.strictObject({
  environment: z.string().min(1),
  release: releaseIdSchema,
  expires: z.string().regex(/^[1-9]\d{0,11}$/).transform(Number),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});

export type ServiceCredentialError = {
  code:
    | "CREDENTIAL_UNAVAILABLE"
    | "CREDENTIAL_INVALID"
    | "CREDENTIAL_WRONG_ENVIRONMENT"
    | "CREDENTIAL_STALE"
    | "CREDENTIAL_EXPIRED";
};
export interface ServiceCredentialSettings {
  readonly SERVICE_CREDENTIAL_FILE: string;
  readonly FUSION_RELEASE: string;
}

/** Returns the token only while the file belongs to staging, to this release and to the present. */
export function serviceToken(text: string, release: string, nowMs: number): Result<string, ServiceCredentialError> {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length !== FIELDS.length || FIELDS.some((field, index) => !lines[index]?.startsWith(field + "=")))
    return err({ code: "CREDENTIAL_INVALID" });
  const parsed = schema.safeParse(
    Object.fromEntries(FIELDS.map((field, index) => [field, lines[index]?.slice(field.length + 1)])),
  );
  if (!parsed.success) return err({ code: "CREDENTIAL_INVALID" });
  const credential = parsed.data;
  if (credential.environment !== "stage") return err({ code: "CREDENTIAL_WRONG_ENVIRONMENT" });
  if (credential.release !== release) return err({ code: "CREDENTIAL_STALE" });
  if (credential.expires * 1000 <= nowMs) return err({ code: "CREDENTIAL_EXPIRED" });
  return ok(credential.token);
}

export async function readServiceToken(
  settings: ServiceCredentialSettings,
  nowMs = Date.now(),
): Promise<Result<string, ServiceCredentialError>> {
  let text: string;
  try {
    text = await readFile(settings.SERVICE_CREDENTIAL_FILE, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return err({ code: "CREDENTIAL_UNAVAILABLE" });
    throw cause;
  }
  return serviceToken(text, settings.FUSION_RELEASE, nowMs);
}
