/**
 * The settings the browser may see. No other browser module reads the environment.
 *
 * The build replaces the exact text `process.env.NEXT_PUBLIC_X` with its value, so write each name out in full.
 * Each setting is a function, because a page has no `process`: a bundle that leaves out a name it never asks for
 * still loads.
 */

/** Explicit rollback switch: only `NEXT_PUBLIC_UNIFIED_ASSET_DATA=false` turns the unified asset data off. */
export function unifiedAssetDataEnabled(): boolean {
  return process.env.NEXT_PUBLIC_UNIFIED_ASSET_DATA !== "false";
}

/** True on the development server, unless the deployment calls itself production. */
export function isDevelopmentBuild(): boolean {
  return (
    typeof process !== "undefined" &&
    process.env.NODE_ENV === "development" &&
    process.env.NEXT_PUBLIC_FUSION_ENV !== "production"
  );
}

/** True for the one origin that may recover a stage approval. Without the setting, no origin may. */
export function isStageRecoveryOrigin(origin: string): boolean {
  return origin === process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN;
}
