import { IDENTITY_UPSTREAM_MAX_BYTES, IDENTITY_UPSTREAM_TIMEOUT_MS } from "../../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../../config/env";
import { serviceClient } from "../../catalog/service";
import { readIdentity } from "./identityStore";

type IdentityContext = { params: Promise<{ hash: string }> };

/** Serves a stored portfolio identity by its hash: from the local app's folder or from the gateway. */
export function createIdentityRead(
  settings: FrontendEnvSource = frontendEnv,
): (request: Request, context: IdentityContext) => Promise<Response> {
  return async (request, context) => {
    const { hash } = await context.params;
    const loaded = settings();
    // Refused settings name no folder. The service client answers them with 503 and sends nothing.
    if (loaded.kind === "error" || loaded.value.APP_ENV !== undefined) return gatewayIdentity(request, hash, settings);
    const identity = await readIdentity(hash, loaded.value.FUSION_IDENTITY_DIRECTORY);
    // A wrong hash and a folder that can't be read are answered like an identity that isn't there.
    if (identity.kind === "error" || identity.value.kind === "none")
      return new Response("Metadata not found", { status: 404 });
    return new Response(identity.value.value, {
      headers: {
        "content-type": "application/json",
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  };
}

async function gatewayIdentity(request: Request, hash: string, settings: FrontendEnvSource): Promise<Response> {
  if (!/^[a-f0-9]{64}$/.test(hash)) return new Response(null, { status: 404 });
  const reply = await serviceClient(fetch, settings).send({
    url: "/api/v1/identity/" + hash,
    timeoutMs: IDENTITY_UPSTREAM_TIMEOUT_MS,
    maxBytes: IDENTITY_UPSTREAM_MAX_BYTES,
    signal: request.signal,
  });
  if (reply.kind === "error") return new Response(null, { status: 503 });
  const { status, bytes } = reply.value;
  // The hash names these exact bytes, so they are passed on as they are. A refusal keeps only its status.
  return new Response(status === 200 ? bytes : null, {
    status,
    headers: { "content-type": "application/json", "x-content-type-options": "nosniff" },
  });
}
