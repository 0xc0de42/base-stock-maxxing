import { getAddress, isHexString, ZeroAddress } from "ethers";
import type { Address, Hex } from "../types";
import { BASE_CLANKER_DEPLOYMENTS, type ClankerVersion } from "./clanker-deployments";

/** Optional public metadata. FusionFactory remains the portfolio registry. */
export interface ClankerIndexedAsset {
  version: ClankerVersion;
  factory: Address; txHash: Hex | null;
  creator?: string | null; createdAt?: string | null; pair?: string | null;
  changes?: Array<number | null>; liquidityUsd?: number | null;
  token: Address; poolId: Hex | null; launcher: Address | null; quote: Address | null;
  name: string | null; symbol: string | null; imageURL: string | null; launchpadId: string | null;
  hidden: boolean; priceUsd: number | null; marketCapUsd: number | null; volume24hUsd: number | null;
  source: "clanker-public-index"; observedAt: number; marketUpdatedAt: number | null;
}
export interface ClankerAssetPage { assets: ClankerIndexedAsset[]; nextCursor: string | null; incomplete: boolean }
const API = "https://www.clanker.world";
const cache = new Map<string, { until: number; result: Promise<unknown> }>();
const record = (v: unknown): Record<string, unknown> | null => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const label = (v: unknown, max: number): string | null => typeof v === "string" && v.length <= max ? v : null;
const numeric = (v: unknown, positive = false): number | null => typeof v === "number" && Number.isFinite(v) && (positive ? v > 0 : v >= 0) ? v : null;
function tokenAddress(v: unknown): Address | null {
  try { const a = typeof v === "string" ? getAddress(v) as Address : null; return a === ZeroAddress ? null : a; } catch { return null; }
}

async function read(endpoint: string): Promise<unknown> {
  const now = Date.now(), cached = cache.get(endpoint);
  if (cached && cached.until > now) return cached.result;
  if (cache.size >= 100) cache.delete(cache.keys().next().value!);
  const result = (async () => {
    const response = await fetch(`${API}${endpoint}`, { headers: { accept: "application/json" }, credentials: "omit",
      redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (response.status === 404) return null;
    if (response.status === 429) throw new Error("Clanker public index is rate limited; retry after its advertised delay.");
    if (!response.ok) throw new Error("Clanker public index is unavailable. Onchain Fusion discovery and manual token entry remain available.");
    if (Number(response.headers.get("content-length") || 0) > 1_000_000) throw new Error("Clanker index response exceeded the supported size.");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Clanker index returned an empty response.");
    let length = 0; const parts: Uint8Array[] = [];
    try {
      while (true) {
        const item = await reader.read(); if (item.done) break;
        length += item.value.byteLength;
        if (length > 1_000_000) throw new Error("Clanker index response exceeded the supported size.");
        parts.push(item.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    const bytes = new Uint8Array(length); let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.length; }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  })();
  cache.set(endpoint, { until: now + 10_000, result });
  try { return await result; }
  catch (error) { if (cache.get(endpoint)?.result === result) cache.delete(endpoint); throw error; }
}

/** Require the matching Base deployment and index type for each generation. */
export function decodeClankerIndexedAsset(value: unknown): ClankerIndexedAsset | null {
  const row = record(value), token = tokenAddress(row?.contract_address);
  if (!row || row.chain_id !== 8453 || !token) return null;
  const factory = tokenAddress(row.factory_address);
  const deployment = BASE_CLANKER_DEPLOYMENTS.find(d => d.factory === factory && d.type === row.type);
  if (!deployment) return null;
  const txHash = isHexString(row.tx_hash, 32) ? row.tx_hash as Hex : null;
  return { token, version: deployment.version, factory: deployment.factory, txHash, poolId: null, launcher: null, quote: null, name: label(row.name, 200), symbol: label(row.symbol, 80),
    imageURL: null, launchpadId: null, hidden: false, priceUsd: null, marketCapUsd: null, volume24hUsd: null,
    source: "clanker-public-index", observedAt: Date.now(), marketUpdatedAt: null };
}

/** /api/tokens/{address}/market schema, independently documented by Clanker. */
export function decodeClankerMarket(value: unknown, now = Date.now()): Pick<ClankerIndexedAsset, "priceUsd" | "marketCapUsd" | "volume24hUsd" | "marketUpdatedAt"> {
  const market = record(record(value)?.market);
  const empty = { priceUsd: null, marketCapUsd: null, volume24hUsd: null, marketUpdatedAt: null };
  if (!market || typeof market.marketDataUpdatedAt !== "string") return empty;
  const updated = Date.parse(market.marketDataUpdatedAt);
  if (!Number.isFinite(updated) || updated > now + 60_000 || now - updated > 20 * 60_000) return empty;
  const priceUsd = numeric(market.priceUsd, true), marketCapUsd = numeric(market.marketCap, true);
  if (priceUsd === null || marketCapUsd === null) return empty;
  return { priceUsd, marketCapUsd, volume24hUsd: numeric(market.volume24h), marketUpdatedAt: updated };
}

function catalogAsset(value: unknown, includeDetails: boolean): ClankerIndexedAsset | null {
  const asset = decodeClankerIndexedAsset(value);
  if (!asset || !includeDetails) return asset;
  const row = record(value)!, related = record(row.related), market = record(related?.market);
  const user = record(related?.user), creator = tokenAddress(row.admin) ?? tokenAddress(row.msg_sender);
  const verified = record(record(user?.verified_addresses)?.primary);
  const username = creator && tokenAddress(verified?.eth_address) === creator ? label(user?.username, 100) : null;
  const updated = typeof market?.marketDataUpdatedAt === "string" ? Date.parse(market.marketDataUpdatedAt) : NaN;
  const fresh = Number.isFinite(updated) && updated <= Date.now() + 60_000 && Date.now() - updated < 20 * 60_000;
  const change = (key: string) => fresh && typeof market?.[key] === "number" && Number.isFinite(market[key]) ? market[key] as number : null;
  const image = label(row.img_url, 2048);
  return { ...asset, creator: username ? `@${username}` : creator,
    createdAt: label(row.deployed_at, 50), pair: label(row.pair, 40),
    imageURL: image?.startsWith("https://") ? image : null,
    ...decodeClankerMarket({ market }),
    liquidityUsd: fresh ? numeric(market?.liquidityUsd) : null,
    changes: ["1h", "4h", "12h", "24h"].map(period => change(`priceChangePercent${period}`)) };
}

/** Native Base candidates; choosing one grants no executor route or Fusion status. */
export async function searchClankerAssets(query = "", options: { cursor?: string; limit?: number; launcher?: Address; trending?: boolean; recent?: boolean } = {}): Promise<ClankerAssetPage> {
  const q = query.trim(), limit = options.limit ?? 20;
  if (q.length > 100 || !Number.isInteger(limit) || limit < 1 || limit > 20 || (options.cursor?.length ?? 0) > 4096)
    throw new Error("Clanker search input exceeds the supported bounds.");
  if (q.startsWith("0x") && !tokenAddress(q) && !isHexString(q, 32)) throw new Error("Enter a valid token address or pool id.");
  if (q && !q.startsWith("0x") && !q.startsWith("@") && (q.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 2)
    throw new Error("Clanker text search needs at least two letters or digits.");
  const params = new URLSearchParams({ chainId: "8453", type: "all", includeMarket: "false" });
  if (options.trending) { params.set("sortBy", "trending"); params.set("includeMarket", "true"); params.set("includeUser", "true"); }
  if (options.recent) { params.set("sortBy", "deployed-at"); params.set("sort", "desc"); params.set("includeMarket", "true"); params.set("includeUser", "true"); }
  if (q) params.set("q", q);
  if (options.cursor) params.set("cursor", options.cursor);
  if (options.launcher) { const launcher = tokenAddress(options.launcher); if (!launcher) throw new Error("Invalid launch wallet."); params.set("msgSender", launcher); }
  const assets: ClankerIndexedAsset[] = [];
  const tokens = new Set<Address>(), cursors = new Set<string>();
  if (options.cursor) cursors.add(options.cursor);
  let nextCursor: string | null = null, incomplete = false;
  // Older versions share this ranked stream. Scan a bounded number of pages
  // and return the upstream continuation when more rows remain.
  for (let scanned = 0; scanned < 4; scanned++) {
    const remaining = limit - assets.length;
    params.set("limit", String(remaining));
    const page = record(await read(`/api/tokens?${params}`));
    if (!page || !Array.isArray(page.data) || page.data.length > remaining)
      throw new Error("Clanker index returned an invalid token page.");
    for (const value of page.data) {
      const asset = catalogAsset(value, !!options.trending || !!options.recent);
      if (asset && !tokens.has(asset.token)) {
        tokens.add(asset.token);
        assets.push(asset);
      }
    }
    incomplete ||= page.partial === true;
    nextCursor = label(page.cursor, 4096);
    if (page.cursor != null && (!nextCursor || cursors.has(nextCursor)))
      throw new Error("Clanker index returned an invalid pagination cursor.");
    if (!nextCursor || assets.length === limit) break;
    cursors.add(nextCursor);
    params.set("cursor", nextCursor);
  }
  return { assets, nextCursor, incomplete: incomplete || (!!nextCursor && assets.length < limit) };
}

export async function readClankerLaunchEnrichment(token: Address): Promise<ClankerIndexedAsset | null> {
  const requested = tokenAddress(token); if (!requested) throw new Error("Invalid Clanker token address.");
  const page = await searchClankerAssets(requested, { limit: 1 });
  const row = page.assets.find(a => a.token === requested);
  if (!row) return null;
  const market = await read(`/api/tokens/${requested}/market?chainId=8453`);
  return { ...row, ...decodeClankerMarket(market), observedAt: Date.now() };
}
