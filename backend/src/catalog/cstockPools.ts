import { getAddress, isAddress, ZeroAddress } from "ethers";
import { z } from "zod";
import { addressSchema, err, ok, type Result } from "@fusion/catalog-contracts";
import pins from "./cstockPools.json";
import { cStockManifestSchema, issuedAtSnapshot } from "./cstockManifest";
import { BASE_CHAIN_ID } from "../config/constants";

const address = addressSchema.refine((a) => isAddress(a) && a !== ZeroAddress).transform((a) => getAddress(a));
const poolFile = z
  .strictObject({
    chainId: z.literal(BASE_CHAIN_ID),
    factory: z.literal("0x9CB220581b91b0C83223012FE69688b92aD07a76"),
    usdc: z.literal("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    tickSpacing: z.literal(10),
    pools: z.array(z.strictObject({ symbol: z.string().min(1), address, pool: address })).length(14),
  })
  .refine(
    ({ pools, usdc }) =>
      pools.every((p) => p.address !== p.pool && p.address !== usdc && p.pool !== usdc) &&
      new Set(pools.map((p) => p.address)).size === pools.length &&
      new Set(pools.map((p) => p.pool)).size === pools.length &&
      new Set(pools.map((p) => p.symbol)).size === pools.length,
  );

type Manifest = z.infer<typeof cStockManifestSchema>;
const invalid = err({ code: "INCONSISTENT_CATALOG" as const });

/** Pins are reviewed by contract. The issuer directory can neither expand nor silently retarget a pool. */
export function selectCStocks(
  input: unknown,
  markets: unknown = pins,
): Result<Manifest, { code: "INCONSISTENT_CATALOG" }> {
  const directory = cStockManifestSchema.safeParse(input);
  const config = poolFile.safeParse(markets);
  if (!directory.success || !config.success) return invalid;
  const byAddress = new Map(directory.data.tokens.map((t) => [t.address, t]));
  const tokens: Manifest["tokens"] = [];
  for (const market of config.data.pools) {
    const stock = byAddress.get(market.address);
    if (!stock || stock.symbol !== market.symbol || stock.decimals !== 8 || !issuedAtSnapshot(stock)) return invalid;
    tokens.push(stock);
  }
  return ok({ ...directory.data, tokens, count: tokens.length, issuedCount: tokens.length });
}
