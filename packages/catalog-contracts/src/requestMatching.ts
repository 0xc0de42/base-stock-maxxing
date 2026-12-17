import type { AssetLoadQuery } from "./load.js";
import type { AssetLoadRequestV2, AssetLoadResponseV2 } from "./loadV2.js";

export function assetQueryKey({ view, scope, filters, sort }: AssetLoadQuery): string {
  return JSON.stringify([scope.chainId, scope.deploymentId, view, filters.search, filters.composition ?? "all", [...filters.sources].sort(), sort]);
}

/** Run after schema decoding, at both the proxy and browser boundaries. */
export function matchesAssetRequest(request: AssetLoadRequestV2, response: AssetLoadResponseV2): boolean {
  const scope = "scope" in request ? request.scope : request.query.scope;
  if (scope.chainId !== response.scope.chainId || scope.deploymentId !== response.scope.deploymentId ||
      request.kind !== response.kind) return false;
  if ("query" in request) {
    const query = "snapshot" in response ? response.snapshot.query : "query" in response ? response.query : undefined;
    if (!query || assetQueryKey(request.query) !== assetQueryKey(query)) return false;
  }
  if (request.kind === "continue") {
    return "snapshot" in response && response.snapshot.snapshotId === request.snapshotId &&
      response.snapshot.pages.length <= request.count && response.snapshot.pages[0]?.cursor === request.cursor;
  }
  if (request.kind === "query") return "snapshot" in response && response.snapshot.pages[0]?.index === 0;
  if (request.kind === "refresh") return response.kind === "refresh" &&
    !!response.ticker === (!!request.includeTicker && response.snapshot.pages[0].index > 0);
  if (request.kind === "check" || request.kind === "lookup") {
    const watch = new Set(request.addresses.map(address => address.toLowerCase()));
    if (request.kind === "check") for (const address of request.ticker?.addresses ?? []) watch.add(address.toLowerCase());
    if (!("rows" in response) || response.rows.some(row => !watch.has(row.identity.address.toLowerCase()))) return false;
    if (request.kind === "check") return response.kind === "check" && response.snapshotId === request.snapshotId;
    return response.kind === "lookup" && (response.launchHints ?? []).every(hint => watch.has(hint.token.toLowerCase()));
  }
  return true;
}
