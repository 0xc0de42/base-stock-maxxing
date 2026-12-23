import { err, ok, type Result } from "@fusion/catalog-contracts";

/** Why the app configuration could not be read. Details carry no URL, header or body text. */
export type AppConfigError =
  | { code: "APP_CONFIG_REDIRECTED"; status: number; target: "vercel-sso" | "other" }
  | { code: "APP_CONFIG_UNREACHABLE"; cause: string }
  | { code: "APP_CONFIG_NOT_JSON"; status: number };

export type AppConfig = { ok: boolean; status: number; body: unknown };

/** A stable label for a network failure: the innermost error code, or its class name. */
export function networkCause(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const code = "code" in current ? current.code : undefined;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
    if (current.name === "TimeoutError" || current.name === "AbortError") return current.name;
    if (current.cause === undefined) return current.message === "unexpected redirect" ? "UNEXPECTED_REDIRECT" : current.name;
    current = current.cause;
  }
  return "UNKNOWN";
}

function redirectTarget(location: string | null, origin: URL): "vercel-sso" | "other" {
  if (location === null || !URL.canParse(location, origin)) return "other";
  const url = new URL(location, origin);
  return url.hostname === "vercel.com" && url.pathname.startsWith("/sso-api") ? "vercel-sso" : "other";
}

/**
 * Reads `/api/config` without following redirects. A redirect usually means the alias is behind
 * Vercel deployment protection, which an unattended batch cannot pass.
 */
export async function readAppConfig(origin: URL, request: typeof fetch = fetch): Promise<Result<AppConfig, AppConfigError>> {
  let response: Response;
  try {
    response = await request(new URL("/api/config", origin), { redirect: "manual", signal: AbortSignal.timeout(15000) });
  } catch (error) {
    return err({ code: "APP_CONFIG_UNREACHABLE", cause: networkCause(error) });
  }
  if (response.status >= 300 && response.status < 400) {
    const target = redirectTarget(response.headers.get("location"), origin);
    await response.body?.cancel();
    return err({ code: "APP_CONFIG_REDIRECTED", status: response.status, target });
  }
  try {
    return ok({ ok: response.ok, status: response.status, body: await response.json() as unknown });
  } catch {
    return err({ code: "APP_CONFIG_NOT_JSON", status: response.status });
  }
}

export function describeAppConfigError(origin: URL, error: AppConfigError): string {
  switch (error.code) {
    case "APP_CONFIG_REDIRECTED":
      return `${error.code}: ${origin.origin}/api/config answered HTTP ${error.status}` +
        (error.target === "vercel-sso" ? " to the Vercel login (deployment protection is on for this alias)." : " with a redirect.");
    case "APP_CONFIG_UNREACHABLE":
      return `${error.code}: ${origin.origin}/api/config failed (${error.cause}).`;
    case "APP_CONFIG_NOT_JSON":
      return `${error.code}: ${origin.origin}/api/config answered HTTP ${error.status} without JSON.`;
  }
}
