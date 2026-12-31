import { none, some, trendingToken, type Option, type TrendingToken } from "@fusion/catalog-contracts";
import { isHash, zeroHash, type Hash } from "viem";
import { z } from "zod";
import { createHttpClient } from "../../../packages/http/src/client.js";

const poolEntry = z.object({
  attributes: z.object({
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
      ranked.set(address, { address, name, symbol, transaction, deployedAt });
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
