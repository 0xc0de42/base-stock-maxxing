import {
  decodeAssetLoadHttpResponseV2,
  decodeAssetLoadRequestV2,
  err,
  ok,
  matchesAssetRequest,
  type AssetLoadError,
  type AssetLoadRequestV2,
  type AssetLoadResponseV2,
  type Result,
} from "@fusion/catalog-contracts";
import { ASSET_LOAD_TIMEOUT_MS } from "../../config/constants";

export type AssetClientError = AssetLoadError | { code: "CANCELLED" | "NETWORK_ERROR" | "INVALID_CONTRACT" };
export interface AssetClient {
  read(request: AssetLoadRequestV2, signal: AbortSignal): Promise<Result<AssetLoadResponseV2, AssetClientError>>;
}

export { assetQueryKey, matchesAssetRequest } from "@fusion/catalog-contracts";

/** Protected Previews need the browser session on this same-origin route. */
export function createAssetClient(fetcher: typeof fetch = fetch): AssetClient {
  return {
    async read(request, signal) {
      const input = decodeAssetLoadRequestV2(request);
      if (input.kind === "error") return err({ code: "INVALID_QUERY" });
      if (signal.aborted) return err({ code: "CANCELLED" });
      let response: Response;
      try {
        response = await fetcher("/api/v1/load", {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify(input.value),
          signal: AbortSignal.any([signal, AbortSignal.timeout(ASSET_LOAD_TIMEOUT_MS)]),
          cache: "no-store",
          credentials: "same-origin",
          redirect: "error",
        });
      } catch {
        return err({ code: signal.aborted ? "CANCELLED" : "NETWORK_ERROR" });
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return err({ code: signal.aborted ? "CANCELLED" : "INVALID_CONTRACT" });
      }
      if (signal.aborted) return err({ code: "CANCELLED" });
      const decoded = decodeAssetLoadHttpResponseV2({ status: response.status, body });
      if (decoded.kind === "error") return err({ code: "INVALID_CONTRACT" });
      if (decoded.value.status !== 200) return err(decoded.value.body);
      return matchesAssetRequest(request, decoded.value.body)
        ? ok(decoded.value.body)
        : err({ code: "INVALID_CONTRACT" });
    },
  };
}
