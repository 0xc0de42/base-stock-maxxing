import { parseIdentityOrigin } from "@fusion/catalog-contracts";
import { loadApplicationDeployment } from "@/src/fusion/live/server/config";
import { externalRequestOrigin, limitedJson, jsonResponse } from "@/src/fusion/live/server/http";
import { MAX_IDENTITY_BYTES, storeIdentity } from "@/src/fusion/index/server/identityStore";
export const runtime = "nodejs";
export async function POST(request: Request): Promise<Response> {
  try {
    if ((await loadApplicationDeployment()).chainId !== 31337) return jsonResponse({ error: "Local metadata storage is available only on the development fork." }, 403);
    const configuredOrigin = process.env.FUSION_IDENTITY_ORIGIN;
    const origin = configuredOrigin === undefined
      ? { kind: "ok" as const, value: externalRequestOrigin(request) }
      : parseIdentityOrigin(configuredOrigin);
    if (origin.kind === "error") return jsonResponse({ error: "Invalid FUSION_IDENTITY_ORIGIN configuration.", code: origin.error.code }, 500);
    const hash = await storeIdentity(await limitedJson(request, MAX_IDENTITY_BYTES));
    return jsonResponse({ uri: `${origin.value}/api/identity/${hash}` });
  } catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : "Unable to store identity metadata." }, 400); }
}
