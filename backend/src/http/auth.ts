import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { VERCEL_OIDC_AUDIENCE, VERCEL_OIDC_ISSUER } from "../config/constants";
import type { ServiceIdentity } from "../config/fusion";
import type { Logger } from "../config/logger";

export function serviceAuth(config: ServiceIdentity, logger: Logger, keys?: JWTVerifyGetKey) {
  // Fusion has no public network route. Caddy fetches only the issuer's
  // public key set through TLS, without receiving Preview credentials.
  const jwks = keys ?? createRemoteJWKSet(new URL("http://caddy:9081/.well-known/jwks"));
  return async (header: string | undefined): Promise<boolean> => {
    if (!header?.startsWith("Bearer ")) return false;
    const token = header.slice(7);
    if (config.APP_ENV !== "stage") {
      const expected = Buffer.from(config.BACKEND_SERVICE_TOKEN);
      const received = Buffer.from(token);
      return expected.length === received.length && timingSafeEqual(expected, received);
    }
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: VERCEL_OIDC_ISSUER,
        audience: VERCEL_OIDC_AUDIENCE,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub"],
      });
      return (
        typeof payload.iat === "number" &&
        payload.iat <= Math.floor(Date.now() / 1000) &&
        typeof payload.sub === "string" &&
        payload.sub.length > 0 &&
        payload.owner_id === config.VERCEL_OWNER_ID &&
        payload.project_id === config.VERCEL_PROJECT_ID &&
        payload.environment === "preview" &&
        typeof payload.deployment_id === "string" &&
        config.STAGE_DEPLOYMENT_IDS.includes(payload.deployment_id)
      );
    } catch (error) {
      // defect: a refused token and a failed key request both reject with an Error
      if (!(error instanceof Error)) throw error;
      logger.warn("fusion.oidc.reject", { name: error.name });
      return false;
    }
  };
}
