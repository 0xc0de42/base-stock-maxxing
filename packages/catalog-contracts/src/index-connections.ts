import { z } from "zod";

export const indexIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/);

/** Direct service credentials only. pg can take a different role, socket or
 * host from URL options and ambient PG* variables. Neither is a role input. */
function privateDatabase(value: string, role: "fusion" | "chain_reader"): boolean {
  const url = URL.parse(value);
  if (
    !url ||
    url.href !== value ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.username !== role ||
    !url.password ||
    !/^\/[A-Za-z0-9_-]+$/.test(url.pathname) ||
    /[?#]/.test(value)
  )
    return false;
  try {
    if (decodeURIComponent(url.password).includes("\0")) return false;
  } catch (cause) {
    if (cause instanceof URIError) return false;
    throw cause;
  }
  return (
    (url.hostname === "127.0.0.1" && url.port !== "0") ||
    (url.hostname === "postgres" && (!url.port || url.port === "5432"))
  );
}

/** Each process extends this allowlist, validates its whole environment and
 * projects only its own settings. Never inherit a launcher's root environment. */
export function indexConnection(role: "fusion" | "chain_reader") {
  return z.strictObject({
    PATH: z.string().optional(),
    HOME: z.string().optional(),
    HOSTNAME: z.string().optional(),
    NODE_ENV: z.enum(["development", "test", "production"]).optional(),
    NODE_VERSION: z.string().optional(),
    YARN_VERSION: z.string().optional(),
    DATABASE_URL: z.string().refine((value) => privateDatabase(value, role)),
    CHAIN_SCOPE_ID: indexIdentifier,
    INDEX_GENERATION_ID: indexIdentifier,
  });
}

/** Report only the refused field, never the URL, secret or raw Zod issue. */
export function invalidIndexField(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue?.code === "unrecognized_keys") return issue.keys[0] ?? "ENVIRONMENT";
  return String(issue?.path[0] ?? "ENVIRONMENT");
}
