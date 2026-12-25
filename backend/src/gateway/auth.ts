import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { VERCEL_OIDC_AUDIENCE, VERCEL_OIDC_ISSUER } from "../config/constants";
import type { GatewayEnv } from "../config/env";
import type { Logger } from "../config/logger";

export function serviceAuth(config: GatewayEnv, logger: Logger, keys?: JWTVerifyGetKey) {
  const jwks = keys ?? createRemoteJWKSet(new URL(VERCEL_OIDC_ISSUER + "/.well-known/jwks"));
  return async (header: string | undefined): Promise<boolean> => {
    if (!header?.startsWith("Bearer ")) return false;
    const token = header.slice(7);
    if (config.APP_ENV === "dev") {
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
        payload.owner_id === config.VERCEL_OWNER_ID &&
        payload.project_id === config.VERCEL_PROJECT_ID &&
        payload.environment === "preview" &&
        typeof payload.deployment_id === "string" &&
        config.STAGE_DEPLOYMENT_IDS.includes(payload.deployment_id)
      );
    } catch (error) {
      // defect: a refused token and a failed key request both reject with an Error
      if (!(error instanceof Error)) throw error;
      logger.warn("gateway.oidc.reject", { name: error.name });
      return false;
    }
  };
}
