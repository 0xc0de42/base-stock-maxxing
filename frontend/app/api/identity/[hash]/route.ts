import { readIdentity } from "@/src/fusion/index/server/identityStore";
export const runtime = "nodejs";
export async function GET(_request: Request, context: { params: Promise<{ hash: string }> }): Promise<Response> {
  try {
    return new Response(await readIdentity((await context.params).hash), { headers: {
      "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "public, max-age=31536000, immutable",
    } });
  } catch { return new Response("Metadata not found", { status: 404 }); }
}
