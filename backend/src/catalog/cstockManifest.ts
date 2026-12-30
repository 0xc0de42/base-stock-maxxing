import { getAddress, isAddress } from "ethers/address";
import { ZeroAddress } from "ethers/constants";
import { z } from "zod";
import { addressSchema, nonnegativeDecimalSchema } from "@fusion/catalog-contracts";
import { BASE_CHAIN_ID, COINBASE_STOCK_ICONS_URL, COINBASE_STOCKS_URL } from "../config/constants";

const identifier = z.string().regex(/^[A-Z0-9]{12}$/);
const amount = nonnegativeDecimalSchema.max(96);
const positive = (value: string) => /[1-9]/.test(value);

// All quantities describe the issuer snapshot. Never use them to settle a transaction.
export const cStockSchema = z.strictObject({
  address: addressSchema
    .refine((value) => isAddress(value) && value !== ZeroAddress)
    .transform((value) => getAddress(value)),
  symbol: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  decimals: z.number().int().min(0).max(255),
  iconUrl: z
    .url({ protocol: /^https$/, hostname: /^api\.coinbase\.com$/ })
    .max(2048)
    .refine((value) => value.startsWith(COINBASE_STOCK_ICONS_URL))
    .optional(),
  isin: identifier.optional(),
  adgmIsin: identifier.optional(),
  firstMintDate: z.iso.datetime().optional(),
  totalSupply: amount.optional(),
  multiplier: amount.refine(positive),
});
export type CStock = z.infer<typeof cStockSchema>;
export const issuedAtSnapshot = (stock: CStock) => stock.totalSupply !== undefined && positive(stock.totalSupply);

export const cStockManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    chainId: z.literal(BASE_CHAIN_ID),
    issuer: z.literal("Coinbase"),
    source: z.literal(COINBASE_STOCKS_URL),
    fetchedAt: z.iso.datetime().refine((value) => Date.parse(value) >= 0),
    count: z.number().int().positive(),
    issuedCount: z.number().int().positive(),
    tokens: z.array(cStockSchema).min(1).max(5000),
  })
  .refine(
    ({ count, issuedCount, tokens }) =>
      tokens.length === count &&
      new Set(tokens.map((token) => token.address)).size === count &&
      tokens.filter(issuedAtSnapshot).length === issuedCount,
    "Duplicate contract or inconsistent stock counts",
  );
