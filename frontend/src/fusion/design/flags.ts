import { isDevelopmentBuild } from "../../config/publicEnv";
import { APP_MODE } from "../config";

/** Developer tools belong to the development server only. Production builds (`next build`, `next start`,
 * the Docker demo) never render them, even when no deployment environment is named. */
const FEATURE_FLAGS = {
  designTools: isDevelopmentBuild() && (APP_MODE === "placeholder" || APP_MODE === "dev"),
} as const;

export const SHOW_DESIGN_PANEL = FEATURE_FLAGS.designTools;
