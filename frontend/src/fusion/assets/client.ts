import { decodeAssetLoadHttpResponse, decodeAssetLoadRequest, err, ok, type AssetLoadError, type AssetLoadQuery, type AssetLoadRequest, type AssetLoadResponse, type Result } from "@fusion/catalog-contracts";

export type AssetClientError = AssetLoadError | { code: "CANCELLED" | "NETWORK_ERROR" | "INVALID_CONTRACT" };
export interface AssetClient { read(request: AssetLoadRequest, signal: AbortSignal): Promise<Result<AssetLoadResponse, AssetClientError>> }
export const assetQueryKey = (query: AssetLoadQuery): string => JSON.stringify({ ...query, filters: { search: query.filters.search, sources: [...query.filters.sources].sort() } });
/** Public same-origin reads never require a wallet. */
export function createAssetClient(fetcher: typeof fetch = fetch, endpoint: "/api/v1/load" | "/api/v1/assets/trending" = "/api/v1/load"): AssetClient {
  return { async read(request, signal) {
    if (decodeAssetLoadRequest(request).kind === "error") return err({ code: "INVALID_QUERY" });
    if (signal.aborted) return err({ code: "CANCELLED" });
    let response: Response;
    try { response = await fetcher(endpoint, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(request), signal, cache: "no-store" }); }
    catch { return err({ code: signal.aborted ? "CANCELLED" : "NETWORK_ERROR" }); }
    let body: unknown;
    try { body = await response.json(); } catch { return err({ code: signal.aborted ? "CANCELLED" : "INVALID_CONTRACT" }); }
    if (signal.aborted) return err({ code: "CANCELLED" });
    const decoded = decodeAssetLoadHttpResponse({ status: response.status, body });
    if (decoded.kind === "error") return err({ code: "INVALID_CONTRACT" });
    if (decoded.value.status !== 200) return err(decoded.value.body);
    const value = decoded.value.body;
    if (request.kind === "continue" ? value.snapshotId !== request.snapshotId || value.pages.length !== 1 || value.pages[0]?.cursor !== request.cursor
      : assetQueryKey(value.query) !== assetQueryKey(request.query) || value.pages[0]?.index !== 0) return err({ code: "INVALID_CONTRACT" });
    return ok(value);
  } };
}
