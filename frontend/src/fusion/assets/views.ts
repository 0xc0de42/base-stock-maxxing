import {
  assetDestinationQuery,
  assetDestinationSources,
  assetLoadQuerySchema,
  err,
  ok,
  type AssetLoadQuery,
  type AssetRow,
  type AssetSource,
  type Result,
} from "@fusion/catalog-contracts";
import { BASE_CHAIN_ID, SUPPORTED_CHAIN_IDS } from "../../config/constants";
import type { AssetInfo } from "../core";
import type { PickerScope } from "../catalog/selection";

export interface AssetDeploymentScope {
  chainId: number;
  contracts: { factory: string };
}
export type AssetViewQuery = AssetLoadQuery & { executionChainId?: number };
/** Canonical Base identity is retained even on a local fork; execution context comes from the backend. */
export function assetViewQuery({
  deployment,
  view,
  search = "",
  sources,
  sort = "interleaved-discovery",
}: {
  deployment: AssetDeploymentScope;
  view: AssetLoadQuery["view"];
  search?: string;
  sources?: AssetSource[];
  sort?: AssetLoadQuery["sort"];
}): Result<AssetViewQuery, { code: "INVALID_QUERY" }> {
  if (
    !/^0x[0-9a-f]{40}$/i.test(deployment.contracts.factory) ||
    /^0x0{40}$/i.test(deployment.contracts.factory) ||
    !SUPPORTED_CHAIN_IDS.includes(deployment.chainId)
  )
    return err({ code: "INVALID_QUERY" });
  const parsed = assetLoadQuerySchema.safeParse({
    view,
    scope: { chainId: BASE_CHAIN_ID, deploymentId: deployment.contracts.factory.toLowerCase() },
    filters: { search, sources: sources ?? assetDestinationSources(view === "discover" ? "discover" : "all") },
    sort,
  });
  return parsed.success ? ok({ ...parsed.data, executionChainId: deployment.chainId }) : err({ code: "INVALID_QUERY" });
}
/** A picker scope selects its source and default order together. */
export function assetPickerQuery(
  deployment: AssetDeploymentScope,
  scope: Exclude<PickerScope, "selected">,
  search = "",
  sort?: AssetLoadQuery["sort"],
) {
  const defaults = assetDestinationQuery({ chainId: BASE_CHAIN_ID, deploymentId: deployment.contracts.factory }, scope);
  const order = scope === "trending" || sort === "provider-trending" ? defaults.sort : (sort ?? defaults.sort);
  return assetViewQuery({ deployment, view: "picker", search, sources: defaults.filters.sources, sort: order });
}
export type AssetPickerCandidate = AssetInfo & { assetRow: AssetRow };
/** Compatibility identity for selection/eligibility only. Render metrics from assetRow without numeric coercion.
 * Registry provenance and cached capability observations never authorize wallet actions. */
export function assetRowToCandidate(row: AssetRow): AssetPickerCandidate {
  return {
    address: `0x${row.identity.address.slice(2)}`,
    chainId: row.execution.kind === "fork" ? row.execution.chainId : row.identity.chainId,
    catalogChainId: row.identity.chainId,
    name: row.metadata.name,
    symbol: row.metadata.symbol,
    nameKey: "",
    pool: null,
    group: row.classification === "stock-token" ? "stock" : "graduate",
    category: row.classification === "stock-token" ? "stock" : "crypto",
    sources: row.provenance,
    capability: {
      inKind: "unknown",
      quote: "unknown",
      reason: "Current account, network, registry and routes must be checked during transaction review.",
    },
    ...(row.metadata.image.kind === "some" ? { logoURI: row.metadata.image.value } : {}),
    trending: {
      ...(row.pairType && row.pairType !== "OTHER" ? { pair: `${row.metadata.symbol}/${row.pairType}` } : {}),
      ...(row.metadata.creator.kind === "some" ? { creator: row.metadata.creator.value.address } : {}),
      ...(row.metadata.createdAtMs.kind === "some"
        ? { createdAt: new Date(row.metadata.createdAtMs.value).toISOString() }
        : {}),
    },
    assetRow: row,
  };
}
/** Selected records outlive page eviction/refresh. Keep their transaction metadata and explicit operator candidates. */
export function assetCandidateRegistry(
  rows: readonly AssetRow[],
  retained: Readonly<Record<string, AssetInfo>>,
): Record<string, AssetInfo> {
  const candidates = { ...retained };
  for (const row of rows) {
    const candidate = assetRowToCandidate(row),
      key = candidate.address.toLowerCase(),
      previous = retained[key];
    candidates[key] = previous
      ? {
          ...candidate,
          ...previous,
          name: candidate.name,
          symbol: candidate.symbol,
          sources: row.provenance,
          group: candidate.group,
          category: candidate.category,
          assetRow: row,
        }
      : candidate;
  }
  return candidates;
}
