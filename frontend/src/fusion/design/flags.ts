import { APP_MODE } from "../config";

const FUSION_ENV =
  typeof process !== "undefined"
    ? process.env.NEXT_PUBLIC_FUSION_ENV
    : undefined;

const FEATURE_FLAGS = {
  designTools:
    FUSION_ENV !== "production" &&
    (APP_MODE === "placeholder" || APP_MODE === "dev"),
} as const;

export const SHOW_DESIGN_PANEL = FEATURE_FLAGS.designTools;
