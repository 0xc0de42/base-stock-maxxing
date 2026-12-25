import type { ServerResponse } from "node:http";
import { addressSchema, decodeAssetLoadRequest, decodeAssetLoadRequestV2 } from "@fusion/catalog-contracts";
import type { IndexedCatalog } from "../../catalog/runtime";
import { withinTimeout } from "../../deadline";
import { parseJson } from "../../decode";
import { relay } from "../reply";

/** How long a load waits for newly indexed launch evidence before answering without it. */
const PRIORITIZE_WAIT_MS = 5_000;

export type WebHandler = (request: Request) => Promise<Response>;

interface AssetLoadCall {
  url: URL;
  body: Buffer<ArrayBuffer>;
  handler: WebHandler;
  /** The launch index, when indexing is enabled. */
  index: IndexedCatalog | undefined;
}

/**
 * Launch tokens a load request names: the addresses of a lookup, or a Clanker
 * search that is itself an address. Any other request names none.
 */
export function requestedLaunchTokens(input: unknown): string[] {
  const current = decodeAssetLoadRequestV2(input);
  const legacy = current.kind === "error" ? decodeAssetLoadRequest(input) : undefined;
  const operation = current.kind === "ok" ? current.value : legacy?.kind === "ok" ? legacy.value : undefined;
  if (operation?.kind === "lookup") return operation.addresses;
  const query = operation && "query" in operation ? operation.query : undefined;
  const address = addressSchema.safeParse(query?.filters.search.trim());
  return query?.filters.sources.includes("clanker") && address.success ? [address.data] : [];
}

/**
 * POST /api/v1/load and /api/v1/assets/trending. With a launch index, the
 * tokens the request names get a bounded chance to be indexed first, so a
 * just-mined launch can join this response.
 */
export async function serveAssetLoad(
  response: ServerResponse,
  { url, body, handler, index }: AssetLoadCall,
): Promise<void> {
  if (index) {
    const input = parseJson(body.toString("utf8"));
    const tokens = input.kind === "some" ? requestedLaunchTokens(input.value) : [];
    if (tokens.length) {
      const indexed = Promise.all(tokens.map((token) => index.prioritize(token))).then(() => undefined);
      await withinTimeout(indexed, PRIORITIZE_WAIT_MS, undefined);
    }
  }
  await relay(response, await handler(new Request(url, { method: "POST", body })));
}
