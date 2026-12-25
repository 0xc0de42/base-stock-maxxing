import { getBytes, sha256, toUtf8Bytes } from "ethers";
import type { CreateForm } from "../core";

const LINKS = ["website", "twitter", "telegram", "github", "youtube", "debox"] as const;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let bits = 0,
    value = 0,
    out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** Identity metadata built from the details entered in the identity step. */
export function identityMetadata(form: CreateForm): string {
  const image = form.image || form.imagePreview;
  const links = Object.fromEntries(LINKS.filter((key) => form[key].trim()).map((key) => [key, form[key].trim()]));
  return JSON.stringify({
    name: form.name.trim(),
    symbol: form.symbol.trim().toUpperCase(),
    description: form.description.trim(),
    ...(image && { image }),
    ...(form.website.trim() && { external_url: form.website.trim() }),
    ...(Object.keys(links).length && { links }),
  });
}

/**
 * CIDv1 (raw codec, sha2-256) of the exact metadata bytes, as ipfs://<cid>.
 * It matches `ipfs add --cid-version 1` for content up to one 256 KiB block; pinning is separate.
 */
export function metadataUri(json: string): string {
  const digest = getBytes(sha256(toUtf8Bytes(json)));
  return `ipfs://b${base32(new Uint8Array([0x01, 0x55, 0x12, 0x20, ...digest]))}`;
}
