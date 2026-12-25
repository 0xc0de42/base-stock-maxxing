import { serviceFetch, serviceOrigin } from "../../../../src/fusion/catalog/service";
import { readIdentity } from "@/src/fusion/index/server/identityStore";
export const runtime = "nodejs";
export async function GET(_request: Request, context: { params: Promise<{ hash: string }> }): Promise<Response> {
  if (process.env.APP_ENV !== undefined) {
    const { hash } = await context.params;
    if (!/^[a-f0-9]{64}$/.test(hash)) return new Response(null, { status: 404 });
    try {
      const response = await serviceFetch(fetch, new URL("/api/v1/identity/" + hash, serviceOrigin()), {
        signal: AbortSignal.any([_request.signal, AbortSignal.timeout(25000)]),
      });
      return new Response(response.ok ? response.body : null, {
        status: response.status,
        headers: { "content-type": "application/json", "x-content-type-options": "nosniff" },
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  try {
    return new Response(await readIdentity((await context.params).hash), {
      headers: {
        "content-type": "application/json",
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  } catch {
    return new Response("Metadata not found", { status: 404 });
  }
}
