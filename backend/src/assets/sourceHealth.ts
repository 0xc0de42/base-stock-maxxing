import { none, some, type AssetLoadError, type AssetSource, type AssetSourceHealth } from "@fusion/catalog-contracts";

export type UnavailableReason = "upstream-failure" | "invalid-data" | "integration-missing";

/** Health for a source that produced no rows and has no usable earlier observation. */
export function unavailableSource(source: AssetSource, reason: UnavailableReason): AssetSourceHealth {
  return {
    source,
    status: "unavailable",
    reason: some(reason),
    fetchedAtMs: none(),
    enumeration: "unknown",
    refresh: "idle",
  };
}

/** The load error for a request in which every listed source is unavailable. */
export function assetsUnavailable(
  sources: readonly AssetSource[],
  reason: UnavailableReason = "upstream-failure",
): AssetLoadError {
  return { code: "ASSETS_UNAVAILABLE", sources: sources.map((source) => unavailableSource(source, reason)) };
}
