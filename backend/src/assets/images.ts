import { open } from "node:fs/promises";
import { join } from "node:path";
import { assetImageSchema, parseIdentityOrigin, none, some, type Option } from "@fusion/catalog-contracts";
import { setBounded } from "../boundedMap";
import { ANVIL_CHAIN_ID, IPFS_GATEWAY_URL } from "../config/constants";
import type { Logger } from "../config/logger";
import { parseJson, tryDecode } from "../decode";
const INLINE_LIMIT = 256 * 1024,
  LOCAL_LIMIT = 5 * 1024 * 1024;
interface ImageContext {
  chainId: number;
  identityOrigin?: string;
  identityDirectory?: string;
}
interface ImageReaderOptions {
  logger: Logger;
  now?: () => number;
}
export type ImageRead = (uri: unknown) => Promise<Option<string>>;
function imageFromMetadata(input: unknown, chainId: number): Option<string> {
  if (!input || typeof input !== "object" || !("image" in input)) return none();
  let image = input.image;
  if (typeof image === "string" && image.startsWith("ipfs://")) {
    const path = image.slice(7).replace(/^ipfs\//, "");
    if (!/^[a-zA-Z0-9]+(?:\/[^?#\s]*)?$/.test(path)) return none();
    image = IPFS_GATEWAY_URL + path;
  }
  const parsed = assetImageSchema.safeParse(image);
  if (!parsed.success || (parsed.data.startsWith("/") && chainId !== ANVIL_CHAIN_ID)) return none();
  return some(parsed.data);
}
function parseMetadata(json: string, chainId: number): Option<string> {
  const metadata = parseJson(json);
  return metadata.kind === "some" ? imageFromMetadata(metadata.value, chainId) : none();
}
export function inlineImage(uri: string, chainId: number): Option<string> {
  const prefix = "data:application/json,";
  if (!uri.startsWith(prefix) || Buffer.byteLength(uri) > INLINE_LIMIT) return none();
  const json = tryDecode(() => some(decodeURIComponent(uri.slice(prefix.length))));
  return json.kind === "some" ? parseMetadata(json.value, chainId) : none();
}
/** No remote metadata fetches. Local identities require explicitly configured origin and directory. */
export function createImageReader(context: ImageContext, { logger, now = Date.now }: ImageReaderOptions): ImageRead {
  const identityOrigin = parseIdentityOrigin(context.identityOrigin);
  const cache = new Map<string, { expires: number; image: Promise<Option<string>> }>();
  const read = async (uri: string): Promise<Option<string>> => {
    if (uri.startsWith("data:application/json,")) return inlineImage(uri, context.chainId);
    if (context.chainId !== ANVIL_CHAIN_ID || identityOrigin.kind === "error" || !context.identityDirectory)
      return none();
    const url = URL.parse(uri);
    if (
      url?.origin !== identityOrigin.value ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/api\/identity\/[a-f0-9]{64}$/.test(url.pathname)
    )
      return none();
    const hash = url.pathname.slice("/api/identity/".length);
    try {
      const file = await open(join(context.identityDirectory, `${hash}.json`), "r");
      try {
        if (!(await file.stat()).isFile()) return none();
        const bytes = Buffer.alloc(LOCAL_LIMIT + 1);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        return bytesRead > LOCAL_LIMIT
          ? none()
          : parseMetadata(bytes.subarray(0, bytesRead).toString("utf8"), context.chainId);
      } finally {
        await file.close();
      }
    } catch (error) {
      // The file system's message names the directory, which is a setting's value, so only its code is logged.
      const failed = error instanceof Error && "code" in error ? { code: error.code } : { error };
      if (failed.code !== "ENOENT") logger.error("identity.io", failed);
      return none();
    }
  };
  return (uri) => {
    if (typeof uri !== "string" || Buffer.byteLength(uri) > INLINE_LIMIT) return Promise.resolve(none());
    // Large inline identities are decoded without retaining their image payload.
    if (uri.length > 8192) return read(uri);
    const found = cache.get(uri);
    if (found && found.expires > now()) return found.image;
    const image = read(uri).then((value) => {
      if (value.kind === "some" && value.value.length > 64 * 1024 && cache.get(uri)?.image === image) cache.delete(uri);
      return value;
    });
    setBounded(cache, uri, { expires: now() + 60_000, image }, 128);
    return image;
  };
}
