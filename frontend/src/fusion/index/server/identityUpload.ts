import { z } from "zod";
import { parseIdentityOrigin } from "@fusion/catalog-contracts";
import {
  ANVIL_CHAIN_ID,
  IDENTITY_STORED_UPSTREAM_MAX_BYTES,
  IDENTITY_UPSTREAM_TIMEOUT_MS,
} from "../../../config/constants";
import { frontendEnv, type FrontendEnvSource } from "../../../config/env";
import { serviceClient } from "../../catalog/service";
import { loadApplicationConfiguration } from "../../live/server/config";
import { failureText, type RouteFailure } from "../../live/server/failure";
import { jsonResponse, limitedJson } from "../../live/server/http";
import { MAX_IDENTITY_BYTES, storeIdentity } from "./identityStore";

const invalidOrigin = (code: string) =>
  jsonResponse({ error: "Invalid FUSION_IDENTITY_ORIGIN configuration.", code }, 500);

/** Stores a portfolio's name, text and image for the development fork: in the local app's folder or at the gateway. */
export function createIdentityUpload(
  settings: FrontendEnvSource = frontendEnv,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const loaded = settings();
    if (loaded.kind === "error") {
      return loaded.error.field === "FUSION_IDENTITY_ORIGIN"
        ? invalidOrigin("INVALID_IDENTITY_ORIGIN")
        : jsonResponse({ code: "IDENTITY_UNAVAILABLE" }, 503);
    }
    const config = loaded.value;
    const refused = (failure: RouteFailure<string>) =>
      config.APP_ENV !== undefined
        ? jsonResponse({ code: "IDENTITY_UNAVAILABLE" }, 503)
        : jsonResponse({ error: failureText(failure, "Unable to store identity metadata.") }, 400);

    const deployment = await loadApplicationConfiguration(config);
    if (deployment.kind === "error") return refused(deployment.error);
    if (deployment.value.chainId !== ANVIL_CHAIN_ID)
      return jsonResponse({ error: "Local metadata storage is available only on the development fork." }, 403);
    const publicOrigin = config.PUBLIC_APP_ORIGIN;
    if (config.APP_ENV !== undefined) {
      if (request.headers.get("origin") !== publicOrigin) return jsonResponse({ code: "INVALID_ORIGIN" }, 403);
      const body = await limitedJson(request, MAX_IDENTITY_BYTES, publicOrigin);
      if (body.kind === "error") return refused(body.error);
      const reply = await serviceClient(fetch, settings).read(
        {
          url: "/api/v1/identity",
          method: "POST",
          headers: { "content-type": "application/json", origin: publicOrigin },
          body: JSON.stringify(body.value),
          timeoutMs: IDENTITY_UPSTREAM_TIMEOUT_MS,
          maxBytes: IDENTITY_STORED_UPSTREAM_MAX_BYTES,
          signal: request.signal,
        },
        // Any JSON is accepted here, because a wrong address has its own answer below.
        z.unknown(),
      );
      if (reply.kind === "error") {
        // Only a refusal is passed on: a status such as 304 can't have a body.
        const status = reply.error.code === "STATUS" && reply.error.status >= 400 ? reply.error.status : 503;
        return jsonResponse({ code: "IDENTITY_UNAVAILABLE" }, status);
      }
      const result = reply.value;
      if (
        !result ||
        typeof result !== "object" ||
        !("uri" in result) ||
        typeof result.uri !== "string" ||
        !result.uri.startsWith(publicOrigin + "/api/identity/") ||
        !/^\/api\/identity\/[a-f0-9]{64}$/.test(result.uri.slice(publicOrigin.length))
      )
        return jsonResponse({ code: "INVALID_RESPONSE" }, 502);
      return jsonResponse({ uri: result.uri });
    }
    const origin = parseIdentityOrigin(config.FUSION_IDENTITY_ORIGIN);
    if (origin.kind === "error") return invalidOrigin(origin.error.code);
    const identity = await limitedJson(request, MAX_IDENTITY_BYTES, publicOrigin);
    if (identity.kind === "error") return refused(identity.error);
    try {
      const hash = await storeIdentity(identity.value, config.FUSION_IDENTITY_DIRECTORY);
      return jsonResponse({ uri: `${origin.value}/api/identity/${hash}` });
    } catch (cause) {
      return refused({ code: "NOT_STORED", cause });
    }
  };
}
