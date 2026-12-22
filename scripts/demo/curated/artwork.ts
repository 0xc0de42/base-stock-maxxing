import { createHash } from "node:crypto";
import { z } from "zod";
import { err, ok } from "@fusion/catalog-contracts";
import { identity } from "./collection";
import type { Recipe } from "./recipes";
import type { Naming } from "../batch/naming";
import catalog from "./artwork.json";

const images = z.record(z.string(), z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.int().positive().max(512_000),
})).parse(catalog);

export function artwork(row: Recipe, naming: Naming = { kind: "fresh" }) {
  // Artwork is keyed by the recipe's fresh symbol; the metadata carries the minted identity.
  const profile = identity(row, naming);
  const entry = images[identity(row).symbol];
  if (!entry) return err("MISSING_ARTWORK");
  const image = "/demo-images/" + entry.sha256 + ".png";
  const metadataURI = "data:application/json," + encodeURIComponent(JSON.stringify({ ...profile, image }));
  if (Buffer.byteLength(metadataURI) > 2048) return err("OVERSIZE_METADATA");
  return ok({ image, metadataURI, ...entry });
}

export async function verifyImage(origin: URL, row: Recipe, naming: Naming = { kind: "fresh" }) {
  const result = artwork(row, naming);
  if (result.kind === "error") return result;
  const { image, bytes, sha256 } = result.value;
  try {
    const response = await fetch(new URL(image, origin), { signal: AbortSignal.timeout(10_000), redirect: "error" });
    if (!response.ok || response.headers.get("content-type") !== "image/png") return err("IMAGE_UNAVAILABLE");
    const data = await response.arrayBuffer();
    return data.byteLength === bytes && createHash("sha256").update(Buffer.from(data)).digest("hex") === sha256
      ? result : err("IMAGE_CHANGED");
  } catch { return err("IMAGE_UNAVAILABLE"); }
}
