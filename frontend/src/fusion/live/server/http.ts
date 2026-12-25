/** Shared request limits for the small read-only BFF. Production edge rate limiting is also recommended. */
export function externalRequestOrigin(request: Request): string {
  const configured = process.env.PUBLIC_APP_ORIGIN;
  if (configured) {
    const url = new URL(configured);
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
export function checkOrigin(request: Request, publicOrigin?: string): void {
  const origin = request.headers.get("origin");
  if (origin && origin !== (publicOrigin ?? externalRequestOrigin(request)))
    throw new Error("Cross-origin requests are not accepted.");
}

export async function limitedJson(request: Request, maximum = 65536, publicOrigin?: string): Promise<unknown> {
  checkOrigin(request, publicOrigin);
  if (!request.headers.get("content-type")?.includes("application/json")) throw new Error("Expected application/json.");
  if (Number(request.headers.get("content-length") || 0) > maximum) throw new Error("Request is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Request body is missing.");
  let size = 0;
  const parts: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maximum) {
      await reader.cancel();
      throw new Error("Request is too large.");
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return JSON.parse(new TextDecoder().decode(all));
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
