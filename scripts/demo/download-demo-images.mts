import { present } from "../lib/values.cts";
// Public market-cap snapshot for the pump.fun category. Run explicitly, never during app startup.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
const { values } = parseArgs({ options: { snapshot: { type: "string" } } });
const root = new URL("../../frontend/", import.meta.url);
const api =
  "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=pump-fun&order=market_cap_desc&per_page=100&page=1&sparkline=false";
async function download(url: string | URL | Request, maximum: number) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok)
    throw new Error(`Download failed: HTTP ${response.status} at ${url}`);
  if (Number(response.headers.get("content-length")) > maximum)
    throw new Error("Download exceeds size limit.");
  const chunks = [];
  let size = 0;
  for await (const chunk of present(response.body)) {
    size += chunk.length;
    if (size > maximum) throw new Error("Download exceeds size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function format(bytes: Buffer) {
  if (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return ["png", "image/png"];
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return ["jpg", "image/jpeg"];
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString()))
    return ["gif", "image/gif"];
  if (
    bytes.subarray(0, 4).toString() === "RIFF" &&
    bytes.subarray(8, 12).toString() === "WEBP"
  )
    return ["webp", "image/webp"];
  throw new Error("Expected a PNG, JPEG, GIF or WebP image.");
}
const snapshot = values.snapshot
  ? JSON.parse(await readFile(values.snapshot, "utf8"))
  : {
      fetchedAt: new Date().toISOString(),
      url: api,
      coins: JSON.parse((await download(api, 2 * 1024 * 1024)).toString()),
    };
if (
  snapshot.url !== api ||
  !Array.isArray(snapshot.coins) ||
  snapshot.coins.length < 96
)
  throw new Error("Expected at least 96 ranked pump.fun category entries.");
interface RankedCoin {
  id: string;
  name: string;
  symbol: string;
  image: string;
  market_cap: number;
}
const coins: RankedCoin[] = snapshot.coins.slice(0, 96).map((raw: unknown) => {
  if (!raw || typeof raw !== "object") throw new Error("Invalid ranking entry");
  const coin = raw as Record<string, unknown>;
  for (const field of ["id", "name", "symbol", "image"])
    if (typeof coin[field] !== "string")
      throw new Error("Invalid ranking text");
  if (typeof coin.market_cap !== "number" || !Number.isFinite(coin.market_cap))
    throw new Error("Invalid market cap");
  return coin as unknown as RankedCoin;
});
if (
  new Set(coins.map((c) => c.id)).size !== 96 ||
  coins.some(
    (c, i) =>
      !Number.isFinite(c.market_cap) ||
      (i > 0 && c.market_cap > coins[i - 1].market_cap),
  )
)
  throw new Error(
    "Ranking must have distinct IDs in descending market-cap order.",
  );
const directory = new URL("public/demo-images/", root);
await mkdir(directory, { recursive: true });
const images = [];
for (let start = 0; start < coins.length; start += 4) {
  images.push(
    ...(await Promise.all(
      coins.slice(start, start + 4).map(async (coin, offset) => {
        const url = new URL(coin.image);
        if (
          url.protocol !== "https:" ||
          url.hostname !== "coin-images.coingecko.com"
        )
          throw new Error("Unexpected image host.");
        const bytes = await download(url, 3 * 1024 * 1024),
          [extension, mime] = format(bytes);
        const sha256 = createHash("sha256").update(bytes).digest("hex"),
          file = `${sha256}.${extension}`;
        await writeFile(new URL(file, directory), bytes);
        return {
          rank: start + offset + 1,
          id: coin.id,
          name: coin.name,
          symbol: coin.symbol,
          marketCapUsd: coin.market_cap,
          sourceImage: coin.image,
          sourcePage: `https://www.coingecko.com/en/coins/${coin.id}`,
          path: `/demo-images/${file}`,
          sha256,
          mime,
          bytes: bytes.length,
        };
      }),
    )),
  );
  console.log(`Downloaded ${images.length}/96 images.`);
}
const manifest = {
  schemaVersion: 1,
  source: "CoinGecko pump.fun category",
  sourceUrl: api,
  sourcePage: "https://www.coingecko.com/en/categories/pump-fun",
  ranking: "market_cap_usd_desc",
  fetchedAt: snapshot.fetchedAt,
  images,
};
await writeFile(
  new URL("config/demo-images.json", root),
  JSON.stringify(manifest, null, 2) + "\n",
);
console.log(
  `Saved ${images.length} image mappings and ${images.reduce((sum, image) => sum + image.bytes, 0)} bytes to ${fileURLToPath(directory)}.`,
);
