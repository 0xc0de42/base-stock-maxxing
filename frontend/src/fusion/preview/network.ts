import { keccak256, toUtf8Bytes } from "ethers";
import { createPreviewAssetService } from "./assetService";
import type { PreviewMarket } from "./market";

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The image a launch put in its metadata. Only inline images can load: the page may not contact other sites. */
export function metadataImage(json: string): string | undefined {
  try {
    const value: unknown = JSON.parse(json);
    const image = value && typeof value === "object" && "image" in value ? value.image : undefined;
    return typeof image === "string" && image.startsWith("data:image/") ? image : undefined;
  } catch {
    return undefined;
  }
}

/** Stands in for the app's own API inside the page. Every other request fails, so the preview cannot reach a
 * server even before the page's content policy blocks it. */
export function createPreviewFetch(market: PreviewMarket, origin: string): typeof fetch {
  const assets = createPreviewAssetService(market);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, origin);
    if (url.origin === origin && init?.method === "POST" && typeof init.body === "string") {
      if (url.pathname === "/api/v1/load") {
        const { status, body } = assets(JSON.parse(init.body));
        return reply(status, body);
      }
      if (url.pathname === "/api/identity") {
        const uri = `${origin}/api/identity/${keccak256(toUtf8Bytes(init.body)).slice(2)}`;
        const image = metadataImage(init.body);
        if (image) market.storeImage(uri, image);
        return reply(200, { uri });
      }
    }
    throw new TypeError("The preview has no network.");
  };
}
