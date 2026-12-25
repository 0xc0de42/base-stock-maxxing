import { IDENTITY_UPSTREAM_TIMEOUT_MS } from "../../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../../config/env";
import { serviceFetch } from "../../catalog/service";
import { readIdentity } from "./identityStore";

type IdentityContext = { params: Promise<{ hash: string }> };

/** Serves a stored portfolio identity by its hash: from the local app's folder or from the gateway. */
export function createIdentityRead(
  settings: FrontendEnvSource = frontendEnv,
): (request: Request, context: IdentityContext) => Promise<Response> {
  return async (request, context) => {
    const { hash } = await context.params;
    const loaded = settings();
    // Refused settings name no folder. `serviceFetch` answers them with 503 and sends nothing.
    if (loaded.kind === "error" || loaded.value.APP_ENV !== undefined) return gatewayIdentity(request, hash, settings);
    try {
      return new Response(await readIdentity(hash, loaded.value.FUSION_IDENTITY_DIRECTORY), {
        headers: {
          "content-type": "application/json",
          "x-content-type-options": "nosniff",
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    } catch {
      return new Response("Metadata not found", { status: 404 });
    }
  };
}

async function gatewayIdentity(request: Request, hash: string, settings: FrontendEnvSource): Promise<Response> {
  if (!/^[a-f0-9]{64}$/.test(hash)) return new Response(null, { status: 404 });
  try {
    const options = { signal: AbortSignal.any([request.signal, AbortSignal.timeout(IDENTITY_UPSTREAM_TIMEOUT_MS)]) };
    const response = await serviceFetch(fetch, "/api/v1/identity/" + hash, options, settings);
    return new Response(response.ok ? response.body : null, {
      status: response.status,
      headers: { "content-type": "application/json", "x-content-type-options": "nosniff" },
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}
