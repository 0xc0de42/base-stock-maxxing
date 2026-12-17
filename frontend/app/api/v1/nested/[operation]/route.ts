import { proxyNested } from "../../../../../src/fusion/catalog/nested-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ operation: string }> }) {
  return proxyNested(request, (await context.params).operation);
}
