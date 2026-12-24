import { selectCStocks } from "../../backend/src/catalog/cstockPools";
import { cacheCStockIcons } from "./cstock-icons.cts";
import { fetchStockListing } from "./stock-listing.cts";
import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { COINBASE_STOCKS_URL } from "../../backend/src/config/constants";
import { cStockManifestSchema, cStockSchema, issuedAtSnapshot, type CStock } from "../../backend/src/catalog/cstockManifest";

// The endpoint is Base-only. Keep issuer decimal lexemes, omitting descriptions and volatile NAV data.
const token = z.object({
  contract_address: z.string(), symbol: z.string(), name: z.string(), decimals: z.number(),
  icon_url: z.string().optional(), isin: z.string().optional(), adgm_isin: z.string().optional(),
  multiplier: z.string(), total_supply: z.string().optional(), first_mint_date: z.string().optional(),
  chain_id: z.literal(8453).optional(), chainId: z.literal(8453).optional(),
}).transform((row): z.input<typeof cStockSchema> => ({
  address: row.contract_address, symbol: row.symbol, name: row.name, decimals: row.decimals,
  iconUrl: row.icon_url, isin: row.isin, adgmIsin: row.adgm_isin, firstMintDate: row.first_mint_date,
  totalSupply: row.total_supply, multiplier: row.multiplier,
})).pipe(cStockSchema);
const page = z.object({
  tokens: z.array(token).min(1).max(500), next_page_token: z.string().min(1).max(4096).optional(),
  partial: z.literal(false).optional(), incomplete: z.literal(false).optional(),
});
type Failure = { code: "ISSUER_UNAVAILABLE" | "INVALID_PAGE" | "INCONSISTENT_CATALOG" };
type Manifest = z.infer<typeof cStockManifestSchema>;
const invalid = err({ code: "INVALID_PAGE" as const });

async function fetchPage(url: URL, fetcher: typeof fetch): Promise<Result<z.infer<typeof page>, Failure>> {
  try {
    const response = await fetcher(url, { headers: { accept: "application/json" }, credentials: "omit",
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000) });
    if (!response.ok || !response.body) return err({ code: "ISSUER_UNAVAILABLE" });
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 4_000_000) return invalid;
        chunks.push(part.value);
      }
    } finally { await reader.cancel(); }
    // Node 22+ exposes the original numeric token to the reviver before IEEE-754 rounding.
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"),
      (key: string, value: unknown, context?: { source?: string }) =>
        (key === "multiplier" || key === "total_supply") && typeof value === "number" ? context?.source : value);
    const parsed = page.safeParse(body);
    return parsed.success ? ok(parsed.data) : invalid;
  } catch (cause) {
    return cause instanceof SyntaxError ? invalid : err({ code: "ISSUER_UNAVAILABLE" });
  }
}

async function directory(issuedOnly: boolean, fetcher: typeof fetch): Promise<Result<Map<string, CStock>, Failure>> {
  const url = new URL(COINBASE_STOCKS_URL);
  url.searchParams.set("page_size", "500");
  if (issuedOnly) url.searchParams.set("include_zero_supply", "false");
  const seen = new Set<string>(), tokens = new Map<string, CStock>();
  for (let i = 0; i < 20; i++) {
    const result = await fetchPage(url, fetcher);
    if (result.kind === "error") return result;
    for (const row of result.value.tokens) {
      if (tokens.has(row.address) || tokens.size >= 5000 || (issuedOnly && !issuedAtSnapshot(row))) return invalid;
      tokens.set(row.address, row);
    }
    const cursor = result.value.next_page_token;
    if (cursor === undefined) return ok(tokens);
    if (seen.has(cursor)) return invalid;
    seen.add(cursor);
    url.searchParams.set("page_token", cursor);
  }
  return invalid;
}

export async function fetchCStocks(fetcher: typeof fetch = fetch): Promise<Result<Manifest, Failure>> {
  const [all, issued] = await Promise.all([directory(false, fetcher), directory(true, fetcher)]);
  if (all.kind === "error") return all;
  if (issued.kind === "error") return issued;
  const tokens = [...all.value.values()].sort((a, b) =>
    a.symbol.localeCompare(b.symbol, "en") || a.address.localeCompare(b.address, "en"));
  for (const stock of issued.value.values()) {
    const original = all.value.get(stock.address);
    if (!original || !issuedAtSnapshot(original) || stock.symbol !== original.symbol || stock.decimals !== original.decimals)
      return err({ code: "INCONSISTENT_CATALOG" });
  }
  const manifest = cStockManifestSchema.safeParse({ schemaVersion: 1, chainId: 8453, issuer: "Coinbase",
    source: COINBASE_STOCKS_URL, fetchedAt: new Date().toISOString(), count: all.value.size, issuedCount: issued.value.size, tokens });
  return manifest.success ? ok(manifest.data) : err({ code: "INCONSISTENT_CATALOG" });
}

async function main() {
  const [directory, listing] = await Promise.all([fetchCStocks(), fetchStockListing()]);
  if (listing.kind === "error") {
    console.error("Kept existing cStocks snapshot", listing.error.code);
    process.exitCode = 1;
    return;
  }
  const result = directory.kind === "ok" ? selectCStocks(directory.value, listing.value) : directory;
  if (result.kind === "error") {
    console.error("Kept existing cStocks snapshot", result.error.code);
    process.exitCode = 1;
    return;
  }
  const icons = await cacheCStockIcons(result.value.tokens);
  await replaceJson(resolve(__dirname, "../../frontend/config/cstock-icons.json"), icons);
  await replaceJson(resolve(__dirname, "../../backend/src/catalog/cstockListing.json"), listing.value);
  await replaceJson(resolve(__dirname, "../../backend/src/catalog/cstocks.json"), result.value);
  console.log("Coinbase cStocks", result.value.count, "total,", result.value.issuedCount, "issued. Review the diff before building.");
}

async function replaceJson(target: string, data: unknown) {
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    await rename(temp, target);
  } finally { await rm(temp, { force: true }); }
}

if (require.main === module) void main().catch(error => { console.error(error); process.exitCode = 1; });
