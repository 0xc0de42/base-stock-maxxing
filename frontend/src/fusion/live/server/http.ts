/** Shared request limits for the small read-only BFF. Production edge rate limiting is also recommended. */
import { readBytes } from "../../../../../packages/http/src/body";

/** The app's own origin, from the loaded settings. A request can't choose it: its URL and forwarded hosts don't count. */
export function appOrigin(publicOrigin: string): string {
  if (publicOrigin) {
    const url = new URL(publicOrigin);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid PUBLIC_APP_ORIGIN configuration.");
    return url.origin;
  }
  throw new Error("Missing PUBLIC_APP_ORIGIN configuration.");
}

/** Refuses a browser on another site. `publicOrigin` is the app's own origin, from the loaded settings. */
export function checkOrigin(request: Request, publicOrigin: string): void {
  const origin = request.headers.get("origin");
  if (origin && origin !== appOrigin(publicOrigin)) throw new Error("Cross-origin requests are not accepted.");
}

/** Reads the JSON that a browser on the app's own site sent, up to `maximum` bytes. */
export async function limitedJson(request: Request, maximum: number, publicOrigin: string): Promise<unknown> {
  checkOrigin(request, publicOrigin);
  if (!request.headers.get("content-type")?.includes("application/json")) throw new Error("Expected application/json.");
  if (Number(request.headers.get("content-length") || 0) > maximum) throw new Error("Request is too large.");
  if (!request.body) throw new Error("Request body is missing.");
  const bytes = await readBytes(request.body, maximum);
  if (bytes.kind === "error") {
    throw bytes.error.code === "BODY_TOO_LARGE" ? new Error("Request is too large.") : bytes.error.cause;
  }
  // Unlike `parseJson`, this accepts bytes that are not UTF-8 and replaces them.
  return JSON.parse(new TextDecoder().decode(bytes.value));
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
