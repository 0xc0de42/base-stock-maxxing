import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { issuedAtSnapshot, type CStock } from "../../backend/src/catalog/cstockManifest";

const digest = (image: Buffer) => createHash("sha256").update(image).digest("hex");
const signature = Buffer.from("89504e470d0a1a0a", "hex");
const maxBytes = 512 * 1024;

async function download(url: string): Promise<Buffer | undefined> {
  const response = await fetch(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000) });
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

/** Copy unchanged, content-addressed Coinbase PNGs. A missing logo must never hide an identity. */
export async function cacheCStockIcons(stocks: CStock[]) {
  const folder = resolve(__dirname, "../../frontend/public/cstocks");
  await mkdir(folder, { recursive: true });
  const urls = new Set(stocks.filter(issuedAtSnapshot).flatMap(s => s.iconUrl ? [s.iconUrl] : []));
  const files: string[] = [];
  const queue = [...urls];
  async function worker() {
    for (let url = queue.pop(); url; url = queue.pop()) {
      const key = /^https:\/\/metadata\.coinbase\.com\/equity_icons\/([a-f0-9]{64})\.png$/.exec(url)?.[1];
      if (!key) continue;
      const path = resolve(folder, key + ".png");
      const previous = await readFile(path).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
      });
      if (previous && digest(previous) === key && previous.subarray(0, 8).equals(signature)) {
        files.push(key);
        continue;
      }
      const image = await download(url).catch(() => undefined);
      if (!image || !image.subarray(0, 8).equals(signature) || digest(image) !== key) {
        console.warn("Skipped unavailable or invalid issuer icon", key);
        continue;
      }
      await writeFile(path, image);
      files.push(key);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  console.log("Verified cStock icons", files.length, "of", urls.size);
  return files.sort();
}
