import {
  assertNever,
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
import { parseJson } from "../../../../packages/http/src/body";
import { createHttpClient, type HttpError } from "../../../../packages/http/src/client";
import { ASSET_LOAD_MAX_BYTES, ASSET_LOAD_TIMEOUT_MS } from "../../config/constants";

export type AssetClientError = AssetLoadError | { code: "CANCELLED" | "NETWORK_ERROR" | "INVALID_CONTRACT" };
export interface AssetClient {
  read(request: AssetLoadRequestV2, signal: AbortSignal): Promise<Result<AssetLoadResponseV2, AssetClientError>>;
}

export { assetQueryKey, matchesAssetRequest } from "@fusion/catalog-contracts";

/** Visitors read a text for each code. Only a reply that never started tells them to check their connection. */
function clientError(error: HttpError): AssetClientError {
  switch (error.code) {
    case "CANCELLED":
      return { code: "CANCELLED" };
    case "TIMEOUT":
    case "NETWORK":
      return { code: error.during === "request" ? "NETWORK_ERROR" : "INVALID_CONTRACT" };
    case "STATUS":
    case "BODY_TOO_LARGE":
    case "INVALID_BODY":
      return { code: "INVALID_CONTRACT" };
    default:
      return assertNever(error);
  }
}

/** Protected Previews need the browser session on this same-origin route. */
export function createAssetClient(fetcher: typeof fetch = fetch): AssetClient {
  const http = createHttpClient({ fetcher });
  return {
    async read(request, signal) {
      const input = decodeAssetLoadRequestV2(request);
      if (input.kind === "error") return err({ code: "INVALID_QUERY" });
      const reply = await http.send({
        url: "/api/v1/load",
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(input.value),
        timeoutMs: ASSET_LOAD_TIMEOUT_MS,
        maxBytes: ASSET_LOAD_MAX_BYTES,
        signal,
        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
      });
      if (reply.kind === "error") return err(clientError(reply.error));
      const body = parseJson(reply.value.bytes);
      if (body.kind === "error") return err(clientError(body.error));
      const decoded = decodeAssetLoadHttpResponseV2({ status: reply.value.status, body: body.value });
      if (decoded.kind === "error") return err({ code: "INVALID_CONTRACT" });
      if (decoded.value.status !== 200) return err(decoded.value.body);
      return matchesAssetRequest(request, decoded.value.body)
        ? ok(decoded.value.body)
        : err({ code: "INVALID_CONTRACT" });
    },
  };
}
