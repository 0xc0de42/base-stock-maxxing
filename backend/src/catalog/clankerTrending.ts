import { clankerMarket, none, some, trendingToken, type Option, type TrendingToken } from "@fusion/catalog-contracts";
import { isHash, zeroHash, type Hash } from "viem";
import { z } from "zod";
import { createHttpClient } from "../../../packages/http/src/client.js";

// Tiny prices arrive as decimal strings in scientific notation. Keep their
// mantissa exact and bound the exponent before allocating the leading zeroes.
const price = z
  .preprocess((raw) => {
    if (typeof raw !== "string" || raw.length > 256) return raw;
    const tiny = /^([1-9])(?:\.(\d+))?[eE]-([1-9]\d{0,2})$/.exec(raw);
    if (!tiny || Number(tiny[3]) > 254) return raw;
    return "0." + "0".repeat(Number(tiny[3]) - 1) + tiny[1] + (tiny[2] ?? "");
  }, clankerMarket.shape.priceUsd)
  .catch(undefined);

const poolEntry = z.object({
  attributes: z.object({
    base_token_price_usd: price,
    market_cap_usd: clankerMarket.shape.marketCapUsd.catch(undefined),
    h24_volume_usd: clankerMarket.shape.volume24hUsd.catch(undefined),
    price_change_percentage: z
      .object({
        h1: clankerMarket.shape.change1h.catch(undefined),
        h24: clankerMarket.shape.change24h.catch(undefined),
      })
      .optional()
      .catch(undefined),
    address: z
      .string()
      .regex(/^0x[\da-f]{40}([\da-f]{24})?$/i)
      .toLowerCase(),
  }),
  relationships: z.object({
    base_token: z.object({ data: z.object({ id: z.string().regex(/^base_0x[\da-f]{40}$/i) }) }),
  }),
});
const metadata = z.object({
  img_url: clankerMarket.shape.image.catch(undefined),
  admin: clankerMarket.shape.admin.catch(undefined),
  deployed_at: z.unknown().optional(),
  tx_hash: z.unknown().optional(),
  chain_id: z.literal(8453),
  contract_address: trendingToken.shape.address,
  name: trendingToken.shape.name,
  symbol: trendingToken.shape.symbol,
});

// The ordered entries identify pools. Only the matching Base token is an asset.
export const trendingFeed = z
  .object({
    trending: z.array(z.unknown()).max(100),
    tokens: z.record(z.string(), z.unknown()),
  })
  .transform(({ trending, tokens }) => {
    const ranked = new Map<string, TrendingToken & { transaction: Option<Hash>; deployedAt: Option<number> }>();
    for (const entry of trending) {
      const pool = poolEntry.safeParse(entry);
      if (!pool.success) continue;
      const token = metadata.safeParse(tokens[pool.data.attributes.address]);
      if (!token.success) continue;
      const { contract_address: address, name, symbol } = token.data;
      if (pool.data.relationships.base_token.data.id.toLowerCase() !== "base_" + address || ranked.has(address))
        continue;
      const hash = token.data.tx_hash;
      const transaction = typeof hash === "string" && isHash(hash) && hash !== zeroHash ? some(hash) : none<Hash>();
      const date = z.iso.datetime({ offset: true }).safeParse(token.data.deployed_at);
      const deployedAt = date.success ? some(Math.floor(Date.parse(date.data) / 1000)) : none<number>();
      const attrs = pool.data.attributes;
      const market = {
        image: token.data.img_url,
        admin: token.data.admin,
        priceUsd: attrs.base_token_price_usd,
        marketCapUsd: attrs.market_cap_usd,
        volume24hUsd: attrs.h24_volume_usd,
        change1h: attrs.price_change_percentage?.h1,
        change24h: attrs.price_change_percentage?.h24,
      };
      ranked.set(address, { address, name, symbol, transaction, deployedAt, market });
    }
    return [...ranked.values()];
  })
  .refine((rows) => rows.length > 0);

export function fetchTrending(signal: AbortSignal) {
  const client = createHttpClient({ fetcher: fetch });
  return client.read(
    {
      url: "https://www.clanker.world/api/tokens/trending",
      timeoutMs: 5000,
      maxBytes: 1_048_576,
      redirect: "error",
      signal,
    },
    trendingFeed,
  );
}
