import { err, ok, type Result } from "@fusion/catalog-contracts";
import { createAssetClient, type AssetClientError } from "../../frontend/src/fusion/assets/client";

export interface RankedAsset { token: string; symbol: string }
export type RankingError = AssetClientError | { code: "RANKING_INCOMPLETE" };

/** Clanker's own trending order, read through the app's backend. A stale source or a short page is not a ranking. */
export async function readRankedAssets(origin: URL, factory: string, count: number,
  fetcher: typeof fetch = fetch): Promise<Result<RankedAsset[], RankingError>> {
  const client = createAssetClient((input, init) => fetcher(new URL(String(input), origin), init));
  const response = await client.read({ version: 2, kind: "query", query: { view: "picker",
    scope: { chainId: 8453, deploymentId: factory.toLowerCase() },
    filters: { search: "", sources: ["clanker"] }, sort: "provider-trending" } }, AbortSignal.timeout(46_000));
  if (response.kind === "error") return response;
  if (response.value.kind !== "query") return err({ code: "INVALID_CONTRACT" });
  const { sources, pages } = response.value.snapshot;
  const rows = pages.flatMap(page => page.rows).slice(0, count);
  if (rows.length < count || sources.some(source => source.status !== "healthy")) return err({ code: "RANKING_INCOMPLETE" });
  return ok(rows.map(({ identity, metadata }) => ({ token: identity.address, symbol: metadata.symbol })));
}
