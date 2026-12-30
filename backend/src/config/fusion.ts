import { err, ok, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { invalidIndexField } from "../../../packages/catalog-contracts/src/index-connections.js";
import {
  devSettings,
  fileSetting,
  hostSetting,
  integerSetting,
  portSetting,
  stageSettings,
} from "../../../packages/fusion-read/src/serviceSettings";
import type { SplitConfigError } from "../../../packages/fusion-read/src/splitConfig";
import { LOG_LEVELS } from "./logger";

// The legacy listener uses the same Preview policy until the split cutover.
export const previewSettings = stageSettings.extend({
  VERCEL_OWNER_ID: z.string().regex(/^team_[a-zA-Z0-9]+$/),
  VERCEL_PROJECT_ID: z.string().regex(/^prj_[a-zA-Z0-9]+$/),
  STAGE_DEPLOYMENT_IDS: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(z.string().regex(/^dpl_[a-zA-Z0-9]+$/)).min(1)),
});
const localSettings = devSettings.extend({ APP_ENV: z.enum(["demo", "dev"]) });
export type ServiceIdentity = z.output<typeof localSettings> | z.output<typeof previewSettings>;

const http = {
  CATALOG_HOST: hostSetting,
  CATALOG_PORT: portSetting,
  CATALOG_SHUTDOWN_TIMEOUT_MS: integerSetting(1, 120000),
  LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
  FUSION_IDENTITY_DIRECTORY: fileSetting,
};

const settings = z.discriminatedUnion("APP_ENV", [
  z.strictObject({ ...localSettings.shape, ...http }),
  z.strictObject({ ...previewSettings.shape, ...http }),
]);

export type FusionHttpSettings = z.output<typeof settings>;

/** Validate the HTTP role in isolation. The public origin also owns identity documents. */
export function loadFusionHttpSettings(input: unknown): Result<FusionHttpSettings, SplitConfigError> {
  const parsed = settings.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ code: "INVALID_SETTING", field: invalidIndexField(parsed.error) });
}
