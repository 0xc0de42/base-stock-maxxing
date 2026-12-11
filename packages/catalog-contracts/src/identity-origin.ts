import { err, ok, type Result } from "./result.js";

/** An explicit metadata issuer origin, never a URL fetch permission. */
export function parseIdentityOrigin(input: unknown): Result<string, { code: "INVALID_IDENTITY_ORIGIN" }> {
  if (typeof input !== "string" || !input || input.trim() !== input) return err({ code: "INVALID_IDENTITY_ORIGIN" });
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return err({ code: "INVALID_IDENTITY_ORIGIN" });
    return ok(url.origin);
  } catch {
    return err({ code: "INVALID_IDENTITY_ORIGIN" });
  }
}
