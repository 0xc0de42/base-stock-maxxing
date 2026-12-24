import { z } from "zod";
import type { Result } from "@fusion/catalog-contracts";
import {
  devSettings,
  parseSplitSettings,
  stageSettings,
  type SplitConfigError,
} from "../../../packages/fusion-read/src/splitConfig";

export type ConfigError = SplitConfigError;

const gateway = z.discriminatedUnion("APP_ENV", [
  devSettings,
  stageSettings.extend({
    VERCEL_OWNER_ID: z.string().regex(/^team_[a-zA-Z0-9]+$/),
    VERCEL_PROJECT_ID: z.string().regex(/^prj_[a-zA-Z0-9]+$/),
    STAGE_DEPLOYMENT_IDS: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.string().regex(/^dpl_[a-zA-Z0-9]+$/)).min(1)),
    // The operator's evidence record. The approval route validates it, so a bad record never stops the gateway.
    STAGE_APPROVAL_REMOVAL: z.string().optional(),
  }),
]);
export type GatewayEnv = z.infer<typeof gateway>;

/** The gateway's settings. The entry point calls this once and passes the result down. */
export function loadGatewayEnv(env: unknown): Result<GatewayEnv, ConfigError> {
  return parseSplitSettings(gateway, env);
}

/** The line a process prints before it refuses to start. It names the setting and never its value. */
export function configErrorLine({ code, field }: ConfigError): string {
  return JSON.stringify({ level: "error", event: "config.invalid", code, field });
}
