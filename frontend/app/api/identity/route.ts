import { serviceFetch, serviceOrigin } from "../../../src/fusion/catalog/service";
import { parseIdentityOrigin } from "@fusion/catalog-contracts";
import { loadApplicationDeployment } from "@/src/fusion/live/server/config";
import { limitedJson, jsonResponse } from "@/src/fusion/live/server/http";
import { MAX_IDENTITY_BYTES, storeIdentity } from "@/src/fusion/index/server/identityStore";
export const runtime = "nodejs";
export async function POST(request: Request): Promise<Response> {
  try {
    if ((await loadApplicationDeployment()).chainId !== 31337)
      return jsonResponse({ error: "Local metadata storage is available only on the development fork." }, 403);
    if (process.env.APP_ENV !== undefined) {
      const origin = process.env.PUBLIC_APP_ORIGIN;
      if (!origin || request.headers.get("origin") !== origin) return jsonResponse({ code: "INVALID_ORIGIN" }, 403);
      const body = await limitedJson(request, MAX_IDENTITY_BYTES);
      const response = await serviceFetch(fetch, new URL("/api/v1/identity", serviceOrigin()), {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(body),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(25000)]),
      });
      if (!response.ok) return jsonResponse({ code: "IDENTITY_UNAVAILABLE" }, response.status);
      const result: unknown = await response.json();
      if (
        !result ||
        typeof result !== "object" ||
        !("uri" in result) ||
        typeof result.uri !== "string" ||
        !result.uri.startsWith(origin + "/api/identity/") ||
        !/^\/api\/identity\/[a-f0-9]{64}$/.test(result.uri.slice(origin.length))
      )
        return jsonResponse({ code: "INVALID_RESPONSE" }, 502);
      return jsonResponse({ uri: result.uri });
    }
    const configuredOrigin = process.env.FUSION_IDENTITY_ORIGIN;
    const origin = parseIdentityOrigin(configuredOrigin);
    if (origin.kind === "error")
      return jsonResponse({ error: "Invalid FUSION_IDENTITY_ORIGIN configuration.", code: origin.error.code }, 500);
    const hash = await storeIdentity(await limitedJson(request, MAX_IDENTITY_BYTES));
    return jsonResponse({ uri: `${origin.value}/api/identity/${hash}` });
  } catch (error) {
    if (process.env.APP_ENV !== undefined) return jsonResponse({ code: "IDENTITY_UNAVAILABLE" }, 503);
    return jsonResponse({ error: error instanceof Error ? error.message : "Unable to store identity metadata." }, 400);
  }
}
