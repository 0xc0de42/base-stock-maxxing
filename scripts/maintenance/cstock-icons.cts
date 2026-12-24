import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { issuedAtSnapshot, type CStock } from "../../backend/src/catalog/cstockManifest";

const digest = (image: Buffer) => createHash("sha256").update(image).digest("hex");
const signature = Buffer.from("89504e470d0a1a0a", "hex");
const maxBytes = 512 * 1024;

const contentAddressed = /^https:\/\/metadata\.coinbase\.com\/equity_icons\/([a-f0-9]{64})\.png$/;

/** Most issuer icon links redirect once, to a file named by its SHA-256. Follow only that hop, and check the name. */
async function download(url: string): Promise<Buffer | undefined> {
  const options = { credentials: "omit", signal: AbortSignal.timeout(15_000) } as const;
  const first = await fetch(url, { ...options, redirect: "manual" });
  const target = first.headers.get("location");
  if (!target) return body(first);
  const key = contentAddressed.exec(target)?.[1];
  if (!key) return;
  const image = await body(await fetch(target, { ...options, redirect: "error" }));
  return image && digest(image) === key ? image : undefined;
}

async function body(response: Response): Promise<Buffer | undefined> {
  if (!response.ok || !response.body) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Copy the issuer's PNGs unchanged, named by their content. The issuer names icons by ticker and can replace
 * one in place, so the returned map binds each contract to the bytes we reviewed. A missing logo never hides a stock. */
export async function cacheCStockIcons(stocks: CStock[]): Promise<Record<string, string>> {
  const folder = resolve(__dirname, "../../frontend/public/cstocks");
  await mkdir(folder, { recursive: true });
  const queue = stocks.filter(issuedAtSnapshot).flatMap(({ address, symbol, iconUrl }) => iconUrl ? [{ address, symbol, iconUrl }] : []);
  const total = queue.length;
  const icons = new Map<string, string>();
  async function worker() {
    for (let stock = queue.pop(); stock; stock = queue.pop()) {
      const image = await download(stock.iconUrl).catch(() => undefined);
      if (!image || !image.subarray(0, 8).equals(signature)) {
        console.warn("Skipped unavailable or invalid issuer icon", stock.symbol);
        continue;
      }
      const key = digest(image);
      await writeFile(resolve(folder, key + ".png"), image);
      icons.set(stock.address.toLowerCase(), key);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  console.log("Saved cStock icons", icons.size, "of", total);
  return Object.fromEntries([...icons].sort(([a], [b]) => a < b ? -1 : 1));
}
