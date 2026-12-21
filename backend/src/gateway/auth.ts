import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { SplitGateway } from "../../../packages/fusion-read/src/splitConfig";

const issuer = "https://oidc.vercel.com/gil7788s-projects";
const audience = "https://vercel.com/gil7788s-projects";

export function serviceAuth(config: SplitGateway, keys?: JWTVerifyGetKey) {
  const jwks = keys ?? createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"));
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
        issuer,
        audience,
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
      if (!(error instanceof Error)) throw error;
      console.warn("gateway.oidc.reject", error.name);
      return false;
    }
  };
}
