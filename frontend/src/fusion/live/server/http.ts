/** Shared request limits for the small read-only BFF. Production edge rate limiting is also recommended. */
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { readBytes } from "../../../../../packages/http/src/body";
import type { RouteFailure } from "./failure";

/** Why a request is not accepted, or why this server can't tell whether it may accept it. */
type RequestFailure = RouteFailure<
  | "ORIGIN_NOT_CONFIGURED"
  | "CROSS_ORIGIN"
  | "WRONG_CONTENT_TYPE"
  | "BODY_TOO_LARGE"
  | "BODY_MISSING"
  | "BODY_UNREADABLE"
  | "INVALID_JSON"
>;

/** The app's own origin, from the loaded settings. A request can't choose it: its URL and forwarded hosts don't count. */
export function appOrigin(publicOrigin: string): Result<string, RequestFailure> {
  if (!publicOrigin) return err({ code: "ORIGIN_NOT_CONFIGURED", message: "Missing PUBLIC_APP_ORIGIN configuration." });
  const url = URL.parse(publicOrigin);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return err({ code: "ORIGIN_NOT_CONFIGURED", message: "Invalid PUBLIC_APP_ORIGIN configuration." });
  return ok(url.origin);
}

/** Refuses a browser on another site. `publicOrigin` is the app's own origin, from the loaded settings. */
export function checkOrigin(request: Request, publicOrigin: string): Result<void, RequestFailure> {
  const origin = request.headers.get("origin");
  if (!origin) return ok(undefined);
  const own = appOrigin(publicOrigin);
  if (own.kind === "error") return own;
  return origin === own.value
    ? ok(undefined)
    : err({ code: "CROSS_ORIGIN", message: "Cross-origin requests are not accepted." });
}

/** Reads the JSON that a browser on the app's own site sent, up to `maximum` bytes. */
export async function limitedJson(
  request: Request,
  maximum: number,
  publicOrigin: string,
): Promise<Result<unknown, RequestFailure>> {
  const sameSite = checkOrigin(request, publicOrigin);
  if (sameSite.kind === "error") return sameSite;
  if (!request.headers.get("content-type")?.includes("application/json"))
    return err({ code: "WRONG_CONTENT_TYPE", message: "Expected application/json." });
  const tooLarge = err({ code: "BODY_TOO_LARGE" as const, message: "Request is too large." });
  if (Number(request.headers.get("content-length") || 0) > maximum) return tooLarge;
  if (!request.body) return err({ code: "BODY_MISSING", message: "Request body is missing." });
  const bytes = await readBytes(request.body, maximum);
  if (bytes.kind === "error")
    return bytes.error.code === "BODY_TOO_LARGE"
      ? tooLarge
      : err({ code: "BODY_UNREADABLE", cause: bytes.error.cause });
  try {
    // Unlike `parseJson`, this accepts bytes that are not UTF-8 and replaces them.
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes.value));
    return ok(value);
  } catch (cause) {
    return err({ code: "INVALID_JSON", cause });
  }
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify(data, (_, value) => (typeof value === "bigint" ? value.toString() : value)),
    {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
    },
  );
}
