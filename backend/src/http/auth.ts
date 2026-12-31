import { timingSafeEqual } from "node:crypto";
import { ok } from "@fusion/catalog-contracts";
import { readServiceToken } from "../../../packages/fusion-read/src/serviceCredential";
import type { ServiceIdentity } from "../config/fusion";
import type { Logger } from "../config/logger";

/** Staging reads its credential on every request, so a rotated or expired one stops working at once. */
export function serviceAuth(config: ServiceIdentity, logger: Logger) {
  return async (header: string | undefined): Promise<boolean> => {
    if (!header?.startsWith("Bearer ")) return false;
    const token = config.APP_ENV === "stage" ? await readServiceToken(config) : ok(config.BACKEND_SERVICE_TOKEN);
    if (token.kind === "error") {
      logger.warn("fusion.credential.reject", { code: token.error.code });
      return false;
    }
    const expected = Buffer.from(token.value);
    const received = Buffer.from(header.slice(7));
    return expected.length === received.length && timingSafeEqual(expected, received);
  };
}
