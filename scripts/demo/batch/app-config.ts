import { err, ok, type Result } from "@fusion/catalog-contracts";

/** Why the app configuration could not be read. Details carry no URL, header or body text. */
export type AppConfigError =
  | { code: "APP_CONFIG_REDIRECTED"; status: number }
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

/** A fresh index may be temporarily behind the funding transaction. Never retry a configured
 * manifest mismatch, a redirect or an authorization failure as an indexing delay. */
export function waitingForIndex({ status, body }: AppConfig): boolean {
  return status === 503 || (status === 200 && typeof body === "object" && body !== null &&
    "configured" in body && body.configured === false);
}

/** Reads `/api/config` without following redirects: the application answers on its own origin. */
export async function readAppConfig(origin: URL, request: typeof fetch = fetch): Promise<Result<AppConfig, AppConfigError>> {
  let response: Response;
  try {
    response = await request(new URL("/api/config", origin), { redirect: "manual", signal: AbortSignal.timeout(15000) });
  } catch (error) {
    return err({ code: "APP_CONFIG_UNREACHABLE", cause: networkCause(error) });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return err({ code: "APP_CONFIG_REDIRECTED", status: response.status });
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
      return `${error.code}: ${origin.origin}/api/config answered HTTP ${error.status} with a redirect.`;
    case "APP_CONFIG_UNREACHABLE":
      return `${error.code}: ${origin.origin}/api/config failed (${error.cause}).`;
    case "APP_CONFIG_NOT_JSON":
      return `${error.code}: ${origin.origin}/api/config answered HTTP ${error.status} without JSON.`;
  }
}
