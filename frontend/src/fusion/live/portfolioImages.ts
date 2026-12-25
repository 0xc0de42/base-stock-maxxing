import { ANVIL_CHAIN_ID, IPFS_GATEWAY_URL, TOKEN_METADATA_TIMEOUT_MS } from "../../config/constants";
import type { LiveMarket } from "./types";

const MAX_METADATA_BYTES = 256 * 1024;
const MAX_LOCAL_METADATA_BYTES = 5 * 1024 * 1024;
export function portfolioImageKey(chainId: number, market: Pick<LiveMarket, "factory" | "token" | "metadataURI">) {
  return JSON.stringify([
    chainId,
    market.factory?.toLowerCase(),
    market.token.address.toLowerCase(),
    market.metadataURI,
  ]);
}
/** Browser-only fetches: no server proxy or implicit Base/fork identity mapping. */
export function portfolioUri(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096 || /\s/.test(value)) return;
  let uri = value;
  if (uri.startsWith("ipfs://")) {
    const path = uri.slice(7).replace(/^ipfs\//, "");
    if (!/^[a-zA-Z0-9]+(?:\/[^?#]*)?$/.test(path)) return;
    uri = `${IPFS_GATEWAY_URL}${path}`;
  }
  try {
    const url = new URL(uri);
    if (url.protocol !== "https:" || url.username || url.password) return;
    return url.href;
  } catch {
    return;
  }
}
function metadataImage(
  metadata: unknown,
  embedded: boolean,
  context?: { chainId: number; origin?: string },
): string | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return;
  const image = (metadata as { image?: unknown }).image;
  // Bundled demo artwork is relative to the viewing app, including localhost/127.0.0.1 aliases.
  if (
    embedded &&
    context?.chainId === ANVIL_CHAIN_ID &&
    context.origin &&
    typeof image === "string" &&
    /^\/demo-images\/[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(image)
  ) {
    try {
      const origin = new URL(context.origin);
      if (["http:", "https:"].includes(origin.protocol) && !origin.username && !origin.password)
        return new URL(image, origin.origin).href;
    } catch {
      return;
    }
  }
  if (
    embedded &&
    typeof image === "string" &&
    image.length <= MAX_LOCAL_METADATA_BYTES &&
    /^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]*={0,2}$/.test(image)
  )
    return image;
  return portfolioUri(image);
}
export async function readPortfolioImage(
  metadataURI: string,
  fetcher: typeof fetch = fetch,
  context?: { chainId: number; origin?: string },
): Promise<string | undefined> {
  if (metadataURI.startsWith("data:application/json,")) {
    if (metadataURI.length > MAX_METADATA_BYTES) return;
    try {
      return metadataImage(
        JSON.parse(decodeURIComponent(metadataURI.slice("data:application/json,".length))),
        true,
        context,
      );
    } catch {
      return;
    }
  }
  let local = false;
  try {
    const url = new URL(metadataURI);
    local =
      context?.chainId === ANVIL_CHAIN_ID &&
      url.origin === context.origin &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      /^\/api\/identity\/[a-f0-9]{64}$/.test(url.pathname);
  } catch {
    /* Unsupported URI falls back below. */
  }
  const limit = local ? MAX_LOCAL_METADATA_BYTES : MAX_METADATA_BYTES;
  const uri = local ? metadataURI : portfolioUri(metadataURI);
  if (!uri) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOKEN_METADATA_TIMEOUT_MS);
  try {
    const response = await fetcher(uri, {
      signal: controller.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
    if (!response.ok || Number(response.headers.get("content-length")) > limit) return;
    const reader = response.body?.getReader();
    if (!reader) return;
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > limit) return;
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const metadata: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return metadataImage(metadata, local, context);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}
// Short-lived, bounded caches include factory and metadata identity, never symbol.
const cache = new Map<string, { expires: number; result: Promise<string | undefined> }>();
export function loadPortfolioImage(chainId: number, market: LiveMarket): Promise<string | undefined> {
  if (!market.factory || !market.metadataURI) return Promise.resolve(undefined);
  const key = portfolioImageKey(chainId, market),
    now = Date.now(),
    found = cache.get(key);
  if (found && found.expires > now) return found.result;
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  const entry = {
    expires: now + 60_000,
    result: readPortfolioImage(market.metadataURI, fetch, {
      chainId,
      origin: typeof window !== "undefined" ? window.location.origin : undefined,
    }),
  };
  cache.set(key, entry);
  return entry.result;
}
