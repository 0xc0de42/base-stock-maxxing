import { APP_MODE } from "../config";

const runtime =
  typeof process !== "undefined"
    ? { build: process.env.NODE_ENV, fusion: process.env.NEXT_PUBLIC_FUSION_ENV }
    : { build: undefined, fusion: undefined };

/** Developer tools belong to the development server only. Production builds (`next build`, `next start`,
 * the Docker demo) never render them, even when no deployment environment is named. */
const FEATURE_FLAGS = {
  designTools:
    runtime.build === "development" &&
    runtime.fusion !== "production" &&
    (APP_MODE === "placeholder" || APP_MODE === "dev"),
} as const;

export const SHOW_DESIGN_PANEL = FEATURE_FLAGS.designTools;
