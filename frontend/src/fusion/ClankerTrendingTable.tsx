"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import type { Address, AssetInfo } from "./core";
import { freshCatalogMetrics, sortAssetRows, type AssetSort, type AssetSortKey, type PickerScope } from "./catalog/selection";

const money = (value?: number | null, unit = "USD") => value == null ? "—" : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(value) + " " + unit;
const short = (value: string) => value.startsWith("0x") ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
const created = (value?: string | null) => !value || !Number.isFinite(Date.parse(value)) ? "—" : new Date(value).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
const names: Record<string, string> = { trending: "Blended trending discovery", recent: "Recent Clanker assets", clanker: "Clanker assets", bankr: "Bankr assets", stocks: "Stock candidates", all: "All assets", fusion: "Fusion portfolios", selected: "Selected assets" };
const columns: Array<{ label: string; key?: AssetSortKey; numeric?: boolean }> = [
  { label: "#" }, { label: "Token", key: "token" }, { label: "Source / capability" }, { label: "Creator", key: "creator" }, { label: "Created", key: "created", numeric: true },
  { label: "1h", key: "1h", numeric: true }, { label: "4h", key: "4h", numeric: true }, { label: "12h", key: "12h", numeric: true }, { label: "24h", key: "24h", numeric: true },
  { label: "Provider volume (24h, USD)", key: "volume", numeric: true }, { label: "Provider supply value (USD)", key: "mcap", numeric: true },
];

/** Shared asset table. The old export name is retained for host compatibility. */
export function ClankerTrendingTable({ assets, selected, toggle, full, loading, hasMore, error, loadMore, emptyLabel, feedLabel = "trending", browsing = false,
  visibleCount = assets.length, incomplete = false, onOpen, settlementUnit }: {
  settlementUnit?: string; browsing?: boolean; emptyLabel?: string; feedLabel?: PickerScope | "recent";
  assets: AssetInfo[]; selected: Address[]; toggle(address: Address): void; full: boolean;
  loading: boolean; hasMore: boolean; error: string; loadMore(): void; visibleCount?: number; incomplete?: boolean; onOpen?(asset: AssetInfo): void;
}) {
  const root = useRef<HTMLDivElement>(null), end = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!end.current || !hasMore || loading) return;
    const container = root.current;
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMore();
    }, { root: container, rootMargin: "100px" });
    observer?.observe(end.current);
    const check = () => { if (container && end.current && end.current.getBoundingClientRect().top <= container.getBoundingClientRect().bottom + 100) loadMore(); };
    container?.addEventListener("scroll", check, { passive: true });
    check();
    return () => { observer?.disconnect(); container?.removeEventListener("scroll", check); };
  }, [loading, hasMore, error, loadMore, assets.length, visibleCount]);
  const [sort, setSort] = useState<AssetSort>(null);
  const cycle = (key: AssetSortKey, numeric?: boolean) => setSort(previous => {
    const first = numeric ? "desc" : "asc";
    if (previous?.key !== key) return { key, dir: first };
    return previous.dir === first ? { key, dir: first === "asc" ? "desc" : "asc" } : null;
  });
  const rows = useMemo(() => sortAssetRows(assets, sort).slice(0, visibleCount), [assets, sort, visibleCount]);
  return <div ref={root} className="mt-3 max-h-[520px] overflow-auto border border-white/10" aria-label={names[feedLabel]}>
    <table className="w-full min-w-[1100px] text-left text-xs">
      <thead className="sticky top-0 z-10 bg-[#0A0C0B] text-[#9BA19A]"><tr>{columns.map(({ label, key, numeric }) => {
        if (!key) return <th key={label} scope="col" className="whitespace-nowrap px-3 py-3 font-medium">{label}</th>;
        const active = sort?.key === key, Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
        return <th key={label} scope="col" aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"} className={`whitespace-nowrap px-3 py-3 font-medium ${numeric && key !== "created" ? "text-right" : ""}`}>
          <button type="button" title="Sort loaded matching candidates; later pages can change this order" onClick={() => cycle(key, numeric)} className={`inline-flex items-center gap-1 hover:text-white ${active ? "text-white" : ""}`}>
            {settlementUnit && key === "volume" ? "Pool volume (≤24h)" : settlementUnit && key === "mcap" ? "Supply value" : label}<Icon aria-hidden className={`h-3 w-3 ${active ? "" : "opacity-40"}`} />
          </button></th>;
      })}</tr></thead>
      <tbody>{rows.map((asset, index) => {
        const picked = selected.some(address => address.toLowerCase() === asset.address.toLowerCase());
        const data = asset.trending, metrics = freshCatalogMetrics(asset), disabled = !picked && full;
        const activate = () => { if (browsing) onOpen?.(asset); else if (!disabled) toggle(asset.address); };
        return <tr ref={index === Math.max(0, rows.length - 8) ? end : undefined} key={`${asset.chainId ?? 8453}:${asset.address.toLowerCase()}`}
          tabIndex={disabled ? undefined : 0} aria-selected={browsing ? undefined : picked} aria-disabled={disabled || undefined}
          title={disabled ? "Selection is full — deselect an asset first" : asset.catalogNote}
          onClick={activate} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); } }}
          className={`border-t border-white/10 outline-none focus-visible:bg-white/[0.08] ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-white/[0.04]"} ${picked ? "bg-lime-300/[0.08] shadow-[inset_3px_0_0_#bef264]" : ""}`}>
          <td className={`px-3 py-3 font-mono ${picked ? "font-bold text-lime-300" : "text-[#9BA19A]"}`}>{index + 1}</td>
          <td className="px-3 py-3"><div className="flex items-center gap-2">{asset.logoURI?.startsWith("https://") && <img src={asset.logoURI} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-8 w-8 rounded-full object-cover" />}<div>
            <div className="font-bold text-white">{asset.symbol}</div><div className="max-w-40 truncate text-[#9BA19A]" title={asset.name}>{asset.name}</div>
            <div className="text-[10px] text-[#7C827C]" title={asset.address}>{asset.version && `${asset.version.toUpperCase()} · `}{short(asset.address)}</div>
          </div></div></td>
          <td className="max-w-52 px-3 py-3"><div>{asset.fusionRegistration ? "Fusion · " : ""}{asset.launchVenue === "bankr" ? "Bankr" : asset.launchVenue === "clanker" ? "Clanker" : asset.sources?.includes("operator") ? "Operator candidate" : "Origin unverified"}{asset.category === "stock" ? " · Stock" : ""}</div>
            <div className="text-[#9BA19A]" title={asset.capability?.reason}>Capability: {asset.capability?.inKind === "available" ? "in-kind reviewed" : "check in launch review"}</div>
            {asset.statsBlock !== undefined && <div className="text-[10px] text-[#7C827C]">Pool observations at block {asset.statsBlock}</div>}
            {metrics && <div className="text-[10px] text-[#7C827C]">{metrics.source} observation {new Date(metrics.observedAt).toLocaleTimeString()} · {metrics.marketUpdatedAt ? "provider timestamp available" : "market update time unknown"}</div>}
          </td>
          <td className="px-3 py-3" title={data?.creator ?? undefined}>{data?.creator ? short(data.creator) : "—"}</td>
          <td className="whitespace-nowrap px-3 py-3">{created(data?.createdAt)}</td>
          {[0,1,2,3].map(i => { const value = data?.changes?.[i] ?? (settlementUnit ? null : metrics?.changes?.[i]); return <td key={i} className={`px-3 py-3 text-right font-mono ${value == null || value === 0 ? "text-[#9BA19A]" : value > 0 ? "text-[#2EBD85]" : "text-[#F6465D]"}`}>{value == null ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(1)}%`}</td>; })}
          <td className="px-3 py-3 text-right font-mono">{money(settlementUnit ? data?.volume : metrics?.volume24hUsd, settlementUnit)}</td><td className="px-3 py-3 text-right font-mono">{money(settlementUnit ? asset.marketCap : metrics?.supplyValueUsd, settlementUnit)}</td>
        </tr>;
      })}</tbody>
    </table>
    {!rows.length && !loading && <p className="p-4 text-sm text-[#9BA19A]">{emptyLabel ?? "No matching assets in the loaded pages."}{hasMore ? " Load more candidates to continue searching." : ""}</p>}
    {loading && <p role="status" className="p-3 text-sm">Loading catalog sources…</p>}
    {!hasMore && !loading && rows.length > 0 && <p className="p-3 text-xs text-[#9BA19A]">{incomplete || error ? "Available rows shown; catalog coverage is incomplete." : feedLabel === "selected" ? `${assets.length} matching selected assets` : `${assets.length} matching candidates in the available source coverage.`}</p>}
  </div>;
}
