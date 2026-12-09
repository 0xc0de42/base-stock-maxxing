"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import type { Address, AssetInfo } from "./core";

const usd = (value?: number | null) => value == null ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 }).format(value);
const short = (value: string) => value.startsWith("0x") ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
const created = (value?: string | null) => !value || !Number.isFinite(Date.parse(value)) ? "—" : new Date(value).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

const feedNames = {
  trending: "trending Clanker assets", recent: "recent Clanker assets",
  all: "All assets", fusion: "Fusion portfolios", selected: "Selected assets",
} as const;

type SortKey = "token" | "creator" | "created" | "1h" | "4h" | "12h" | "24h" | "volume" | "liquidity" | "mcap";
type Sort = { key: SortKey; dir: "asc" | "desc" } | null;

const columns: Array<{ label: string; key?: SortKey; numeric?: boolean }> = [
  { label: "#" },
  { label: "Token", key: "token" }, { label: "Creator", key: "creator" }, { label: "Created", key: "created", numeric: true },
  { label: "1h", key: "1h", numeric: true }, { label: "4h", key: "4h", numeric: true }, { label: "12h", key: "12h", numeric: true }, { label: "24h", key: "24h", numeric: true },
  { label: "Volume (24h)", key: "volume", numeric: true }, { label: "Liquidity", key: "liquidity", numeric: true }, { label: "MCap", key: "mcap", numeric: true },
];
const changeIndex: Partial<Record<SortKey, number>> = { "1h": 0, "4h": 1, "12h": 2, "24h": 3 };

function sortValue(asset: AssetInfo, key: SortKey): string | number | null {
  const data = asset.trending;
  switch (key) {
    case "token": return asset.symbol?.toLowerCase() || null;
    case "creator": return data?.creator?.toLowerCase() || null;
    case "created": { const t = data?.createdAt ? Date.parse(data.createdAt) : NaN; return Number.isFinite(t) ? t : null; }
    case "volume": return data?.volume ?? null;
    case "liquidity": return data?.liquidity ?? null;
    case "mcap": return asset.marketCap ?? null;
    default: return data?.changes?.[changeIndex[key]!] ?? null;
  }
}

export function ClankerTrendingTable({ assets, selected, toggle, full, loading, hasMore, error, loadMore, emptyLabel, feedLabel = "trending", browsing = false }: {
  browsing?: boolean;
  emptyLabel?: string;
  feedLabel?: keyof typeof feedNames;
  assets: AssetInfo[]; selected: Address[]; toggle(address: Address): void; full: boolean;
  loading: boolean; hasMore: boolean; error: string; loadMore(): void;
}) {
  const root = useRef<HTMLDivElement>(null), end = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!end.current || !hasMore || loading) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) loadMore(); }, { root: root.current, rootMargin: "120px" });
    observer.observe(end.current);
    const container = root.current;
    const check = () => {
      if (container && end.current && end.current.getBoundingClientRect().top <= container.getBoundingClientRect().bottom + 120) loadMore();
    };
    container?.addEventListener("scroll", check, { passive: true });
    check();
    return () => { observer.disconnect(); container?.removeEventListener("scroll", check); };
  }, [loading, hasMore, error, loadMore, assets.length]);
  const [sort, setSort] = useState<Sort>(null);
  // Numeric columns start high→low, text columns A→Z; third click restores the feed order.
  const cycle = (key: SortKey, numeric?: boolean) => setSort(prev => {
    const first = numeric ? "desc" : "asc";
    if (prev?.key !== key) return { key, dir: first };
    return prev.dir === first ? { key, dir: first === "asc" ? "desc" : "asc" } : null;
  });
  const rows = useMemo(() => {
    if (!sort) return assets;
    const factor = sort.dir === "asc" ? 1 : -1;
    return assets.map((asset, index) => ({ asset, index, value: sortValue(asset, sort.key) })).sort((a, b) => {
      if (a.value == null || b.value == null) return a.value == null && b.value == null ? a.index - b.index : a.value == null ? 1 : -1; // empty values always last
      const diff = typeof a.value === "number" && typeof b.value === "number" ? a.value - b.value : String(a.value).localeCompare(String(b.value));
      return diff ? diff * factor : a.index - b.index;
    }).map(row => row.asset);
  }, [assets, sort]);
  let exhausted = `All ${assets.length} matching tokens loaded.`;
  if (feedLabel === "selected") exhausted = `${assets.length} selected tokens`;
  if (feedLabel === "trending" || feedLabel === "recent") {
    exhausted = `All ${assets.length} matching ${feedLabel} tokens loaded. Clanker has no next page.`;
  }
  const empty = emptyLabel ?? (feedLabel === "fusion" ? "No matching Fusion portfolios." : "No matching assets.");
  return <div ref={root} className="mt-3 max-h-[520px] overflow-auto border border-white/10" aria-label={feedNames[feedLabel]}>
    <table className="w-full min-w-[1100px] text-left text-xs">
      <thead className="sticky top-0 z-10 bg-[#0A0C0B] text-[#9BA19A]"><tr>{columns.map(({ label, key, numeric }) => {
        if (!key) return <th key={label} scope="col" className="whitespace-nowrap px-3 py-3 font-medium">{label}</th>;
        const active = sort?.key === key;
        const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
        return <th key={label} scope="col" aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"} className={`whitespace-nowrap px-3 py-3 font-medium ${numeric && key !== "created" ? "text-right" : ""}`}>
          <button type="button" onClick={() => cycle(key, numeric)} className={`inline-flex items-center gap-1 hover:text-white ${active ? "text-white" : ""}`}>
            {label}<Icon aria-hidden className={`h-3 w-3 ${active ? "" : "opacity-40"}`} />
          </button>
        </th>;
      })}</tr></thead>
      <tbody>{rows.map((asset, index) => {
        const picked = selected.some(address => address.toLowerCase() === asset.address.toLowerCase());
        const data = asset.trending;
        const disabled = !picked && full;
        const activate = () => { if (!disabled && !browsing) toggle(asset.address); };
        return <tr ref={index === Math.max(0, rows.length - 100) ? end : undefined} key={asset.address}
          tabIndex={disabled || browsing ? undefined : 0} aria-selected={browsing ? undefined : picked} aria-disabled={disabled || undefined}
          title={disabled ? "Selection is full — deselect an asset first" : undefined}
          onClick={activate} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } }}
          className={`border-t border-white/10 outline-none focus-visible:bg-white/[0.08] ${disabled ? "cursor-not-allowed opacity-50" : `${browsing ? "" : "cursor-pointer"} hover:bg-white/[0.04]`} ${picked ? "bg-lime-300/[0.08] shadow-[inset_3px_0_0_#bef264]" : ""}`}>
          <td className={`px-3 py-3 font-mono ${picked ? "font-bold text-lime-300" : "text-[#9BA19A]"}`}>{index + 1}</td>
          <td className="px-3 py-3"><div className="flex items-center gap-2">{asset.logoURI && <img src={asset.logoURI} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-8 w-8 rounded-full object-cover" />}<div><div className="font-bold text-white">{browsing ? <a href={`https://www.clanker.world/clanker/${asset.address}`} target="_blank" rel="noopener noreferrer" className="hover:underline">{asset.symbol}</a> : asset.symbol}</div><div className="max-w-40 truncate text-[#9BA19A]" title={asset.name}>{asset.name}</div><div className="text-[10px] text-[#7C827C]" title={asset.address}>{asset.version && <span title={`Clanker ${asset.version.toUpperCase()}`}>{asset.version.toUpperCase()} · </span>}{data?.pair ?? "—"} · {short(asset.address)}</div></div></div></td>
          <td className="px-3 py-3" title={data?.creator ?? undefined}>{data?.creator ? short(data.creator) : "—"}</td>
          <td className="whitespace-nowrap px-3 py-3">{created(data?.createdAt)}</td>
          {[0, 1, 2, 3].map(i => { const value = data?.changes?.[i]; return <td key={i} className={`px-3 py-3 text-right font-mono ${value == null || value === 0 ? "text-[#9BA19A]" : value > 0 ? "text-[#2EBD85]" : "text-[#F6465D]"}`}>{value == null ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(1)}%`}</td>; })}
          <td className="px-3 py-3 text-right font-mono">{usd(data?.volume)}</td><td className="px-3 py-3 text-right font-mono">{usd(data?.liquidity)}</td><td className="px-3 py-3 text-right font-mono">{usd(asset.marketCap)}</td>
        </tr>;
      })}</tbody>
    </table>
    {!assets.length && !loading && !error && <p className="p-4 text-sm text-[#9BA19A]">{empty}</p>}
    {loading && <p role="status" className="p-3 text-sm">Loading tokens…</p>}
    {!hasMore && !loading && !error && assets.length > 0 && <p className="p-3 text-xs text-[#9BA19A]">{exhausted}</p>}
  </div>;
}
