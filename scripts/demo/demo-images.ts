import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
export interface DemoImage {
  rank: number;
  id: string;
  name: string;
  symbol: string;
  sourcePage: string;
  path: string;
  sha256: string;
  mime: string;
  bytes: number;
}
export function loadDemoImages(file: string): {
  digest: string;
  images: DemoImage[];
} {
  const raw = readFileSync(file, "utf8"),
    catalog = JSON.parse(raw);
  if (
    catalog.schemaVersion !== 1 ||
    !Array.isArray(catalog.images) ||
    catalog.images.length !== 96
  )
    throw new Error("Demo image catalog must contain 96 images.");
  for (const [i, image] of catalog.images.entries()) {
    if (
      image.rank !== i + 1 ||
      !/^[a-f0-9]{64}$/.test(image.sha256) ||
      !new RegExp(`^/demo-images/${image.sha256}\\.(png|jpg|gif|webp)$`).test(
        image.path,
      ) ||
      !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
        image.mime,
      ) ||
      typeof image.name !== "string" ||
      typeof image.symbol !== "string" ||
      typeof image.id !== "string" ||
      !/^https:\/\/www\.coingecko\.com\/en\/coins\/[a-z0-9-]+$/.test(
        image.sourcePage,
      )
    )
      throw new Error("Invalid demo image catalog entry.");
    const bytes = readFileSync(
      resolve(dirname(file), "../public", "." + image.path),
    );
    if (
      bytes.length !== image.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== image.sha256
    )
      throw new Error(`Demo image is missing or changed: ${image.id}.`);
  }
  return {
    digest: createHash("sha256").update(raw).digest("hex"),
    images: catalog.images,
  };
}
export function demoImageMetadata(
  name: string,
  symbol: string,
  image: DemoImage,
): string {
  const metadata = {
    name,
    symbol,
    description: `Local fork demo: ${name}. Artwork from ${image.name.slice(0, 80)} (${image.symbol.slice(0, 20)}), via CoinGecko's pump.fun category.`,
    image: image.path,
    external_url: image.sourcePage,
  };
  const uri =
    "data:application/json," + encodeURIComponent(JSON.stringify(metadata));
  if (Buffer.byteLength(uri) > 2048)
    throw new Error("Demo image metadata exceeds the on-chain URI limit.");
  return uri;
}
