import { decodeProviderIdentity } from "../../../../../packages/catalog-domain/src/identity";
import { getAddress, ZeroAddress } from "ethers";
import type { Address, AssetInfo } from "../../core";
import { readCatalogJson } from "../../catalog/http";
import { matchesAsset, type CatalogPage } from "../../catalog/types";

// Official schemas: https://docs.bankr.bot/token-launching/launch-sdk/launch-index/
// Stock membership: https://docs.bankr.bot/token-launching/index-tokens-quickstart/
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const label = (value: unknown, max = 200): string | undefined => typeof value === "string" && value.length <= max ? value : undefined;
const numeric = (value: unknown, positive = false): number | undefined => typeof value === "number" && Number.isFinite(value) && (positive ? value > 0 : value >= 0) ? value : undefined;
function address(value: unknown): Address | undefined {
  try { const a = typeof value === "string" ? getAddress(value) as Address : undefined; return a === ZeroAddress ? undefined : a; } catch { return undefined; }
}
function baseAsset(token: Address, symbol?: string, name?: string): AssetInfo {
  return { address: token, chainId: 8453, symbol: symbol || token.slice(0, 10), name: name || symbol || token,
    nameKey: "", group: "graduate", category: "crypto", pool: null, change: 0,
    capability: { inKind: "unknown", quote: "unknown", reason: "Catalog candidate. Fusion admission and transfer behavior are checked in launch review." } };
}

export function decodeBankrAsset(value: unknown, now = Date.now()): AssetInfo | undefined {
  const row = record(value), decoded = decodeProviderIdentity("bankr", value);
  if (!row || decoded.kind === "none") return;
  const token = decoded.value.address;
  const market = record(row.market), priceUsd = numeric(market?.priceUsd, true), supplyValueUsd = numeric(market?.marketCapUsd, true);
  const priced = priceUsd !== undefined && supplyValueUsd !== undefined;
  const image = label(row.imageUrl, 2048), deployed = label(row.deployedAt, 50);
  return { ...baseAsset(token, label(row.symbol, 80), label(row.name)), source: "bankr-public-index", sources: ["bankr"], launchVenue: "bankr",
    logoURI: image?.startsWith("https://") ? image : undefined,
    trending: { creator: address(row.launcher), createdAt: deployed && Number.isFinite(Date.parse(deployed)) ? deployed : undefined, pair: address(row.quoteAddress) },
    catalogMetrics: { source: "bankr", observedAt: now, priceUsd, supplyValueUsd,
      // Bankr uses null prices and zero volume for unpriced launches. That zero is unknown.
      volume24hUsd: priced ? numeric(market?.volume24hUsd) : undefined },
    catalogNote: row.hidden === true ? "Hidden in Bankr's default listing; included from its full public index. Fusion capability is unverified."
      : "Bankr launch index. Market values are provider observations; their underlying update time is not supplied." };
}

export async function searchBankrAssets(query = "", options: { cursor?: string; limit?: number } = {}): Promise<CatalogPage> {
  const limit = options.limit ?? 20, q = query.trim();
  if (!Number.isInteger(limit) || limit < 1 || limit > 20 || q.length > 64 || (options.cursor?.length ?? 0) > 256) throw new Error("Invalid Bankr catalog request");
  const params = new URLSearchParams({ chain: "base", provider: "bankr_v4", visibility: "all", limit: String(limit) });
  if (q) params.set("q", q);
  if (options.cursor) params.set("cursor", options.cursor);
  const page = record(await readCatalogJson(`https://api.bankr.bot/launches?${params}`));
  if (!page || !Array.isArray(page.launches) || page.launches.length > limit) throw new Error("Invalid Bankr catalog page");
  const next = page.nextCursor;
  if (next !== null && (typeof next !== "string" || !next || next.length > 256 || next === options.cursor)) throw new Error("Invalid Bankr continuation cursor");
  const observedAt = Date.now(), assets = page.launches.map(row => decodeBankrAsset(row, observedAt)).filter((a): a is AssetInfo => !!a);
  return { source: "bankr", chainId: 8453, assets, nextCursor: next, incomplete: !!page.incomplete || assets.length !== page.launches.length,
    observedAt, coverage: "Official Base Bankr Hook index, including hidden SDK launches; newest first. Bankr supplies no trending score or complete market-update timestamp." };
}

export function decodeStockAsset(value: unknown): AssetInfo | undefined {
  const row = record(value), decoded = decodeProviderIdentity("stocks", value);
  if (!row || decoded.kind === "none") return;
  const token = decoded.value.address;
  return { ...baseAsset(token, label(row.symbol, 80), label(row.name)), source: "bankr-stock-components", sources: ["stocks"], category: "stock", group: "stock",
    // eligible, depth2PctUsd and refusal describe Bankr's index product only.
    catalogNote: "Listed as a stock component by Bankr. This does not establish issuer rights, transfer eligibility, liquidity or permission to use it in Fusion.",
    capability: { inKind: "unknown", quote: "unknown", reason: "Stock candidate only. Requires independently reviewed asset admission and a funded Fusion simulation." } };
}

export async function searchStockAssets(query = "", options: { cursor?: string; limit?: number } = {}): Promise<CatalogPage> {
  const limit = options.limit ?? 20, q = query.trim();
  if (!Number.isInteger(limit) || limit < 1 || limit > 20 || q.length > 64 || (options.cursor && !/^stocks:[0-9]{1,6}$/.test(options.cursor))) throw new Error("Invalid stock catalog request");
  const body = record(await readCatalogJson("https://api.bankr.bot/indexes/components?chain=base&kind=stocks", 60_000));
  if (!body || !Array.isArray(body.components) || body.components.length > 5000) throw new Error("Invalid stock component catalog");
  const decoded = body.components.map(decodeStockAsset).filter((a): a is AssetInfo => !!a);
  const rows = [...new Map(decoded.map(a => [a.address.toLowerCase(), a])).values()].filter(a => matchesAsset(a, q));
  const offset = options.cursor ? Number(options.cursor.slice(7)) : 0;
  if (offset > rows.length) throw new Error("Stock catalog changed; refresh this source");
  return { source: "stocks", chainId: 8453, assets: rows.slice(offset, offset + limit), nextCursor: offset + limit < rows.length ? `stocks:${offset + limit}` : null,
    incomplete: !!body.incomplete || decoded.length !== body.components.length, observedAt: Date.now(),
    coverage: "Bankr's Base stock-component catalog, not an exhaustive list of stocks on Base. Its index eligibility is not Fusion eligibility. Prices and execution capabilities are unknown." };
}
