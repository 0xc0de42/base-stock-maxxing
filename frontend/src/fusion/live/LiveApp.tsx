"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { JsonRpcProvider } from "ethers";
import { ArrowLeft, ArrowUpRight, Layers, RefreshCw, Rocket, Search, Star, Wallet } from "lucide-react";
import { Alert, Button, Input, StatusBadge } from "@/src/ui";
import { FUSION_MOTION_CSS, FusionLoader, FusionMark } from "../Brand";
import { LiveBackend } from "./backend";
import { selectedVenueAdapter } from "./selectedVenue";
import { useWallet, type WalletPort } from "./wallet";
import { useLiveSnapshot } from "./useLiveSnapshot";
import { errorMessage, parseTokenAmount } from "./units";
import { amount, ExplorerLink, Field, Panel, PlanReview, ProgressNotice, Select, short, Stat } from "./components";
import { LaunchView } from "./LaunchView";
import { readSpotValuation, type SpotValuation } from "./valuation";
import type { ActionRequest, Address, DeploymentManifest, ExecutionResult, HolderRewards, LiveMarket, LiveSnapshot, PreparedAction, Progress, Venue } from "./types";

interface Configuration { configured: boolean; venue: Venue; manifest?: DeploymentManifest; message?: string; metadataUpload?: boolean }
interface SavedTransaction { hash: string; kind: string; status: "pending" | "confirmed" | "reverted" | "replaced" | "cancelled"; at: number; block?: number }
function validTransactions(value: unknown): SavedTransaction[] {
  return Array.isArray(value) ? value.filter((v: SavedTransaction) => v && /^0x[\da-f]{64}$/i.test(v.hash) && typeof v.kind === "string" && Number.isFinite(v.at) && ["pending", "confirmed", "reverted", "replaced", "cancelled"].includes(v.status)).slice(0, 50) : [];
}
export interface LiveUiContext {
  backend: LiveBackend; snapshot: LiveSnapshot; wallet: WalletPort; metadataUpload: boolean;
  refresh(minimumBlock?: number): Promise<void>;
  notify(message: string): void;
  progress(progress: Progress, kind: string): void;
  completed(result: ExecutionResult, kind: string): Promise<void>;
}

export default function LiveApp() {
  const [configuration, setConfiguration] = useState<Configuration>();
  const [configError, setConfigError] = useState("");
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<"discover" | "launch" | "holdings" | "favorites" | "activity">("discover");
  const [detail, setDetail] = useState<Address>();
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState<string[]>([]);
  const [transactions, setTransactions] = useState<SavedTransaction[]>([]);
  const wallet = useWallet(configuration?.manifest?.chainId ?? 8453);
  const signerRef = useRef(wallet.signer); signerRef.current = wallet.signer;
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/config", { cache: "no-store", signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error("Unable to read deployment configuration.");
      const result = await response.json() as Configuration;
      setConfiguration(result);
    }).catch(error => { if (!controller.signal.aborted) setConfigError(errorMessage(error)); });
    return () => controller.abort();
  }, []);
  const provider = useMemo(() => configuration?.configured && typeof window !== "undefined"
    ? new JsonRpcProvider(new URL("/api/rpc", window.location.origin).href, undefined, { batchMaxCount: 50, cacheTimeout: -1 }) : undefined, [configuration]);
  useEffect(() => () => { provider?.destroy(); }, [provider]);
  const backend = useMemo(() => provider && configuration?.manifest
    ? new LiveBackend(configuration.manifest, provider, () => signerRef.current(), selectedVenueAdapter) : undefined, [configuration, provider]);
  const account = wallet.connected && !wallet.wrongNetwork ? wallet.account : undefined;
  const { snapshot, error, busy, refresh } = useLiveSnapshot(backend, account);
  const storageKey = configuration?.manifest ? `fusion.live.v1:${configuration.manifest.chainId}:${configuration.manifest.contracts.factory.toLowerCase()}:${account?.toLowerCase() || "public"}` : "";
  const activeStorageKey = useRef(storageKey); activeStorageKey.current = storageKey;
  useEffect(() => {
    setDetail(undefined);
    if (!storageKey) return;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "{}");
      setFavorites(Array.isArray(saved.favorites) ? saved.favorites.filter((v: unknown) => typeof v === "string" && /^0x[\da-f]{40}$/i.test(v)) : []);
      setTransactions(validTransactions(saved.transactions));
    } catch { setFavorites([]); setTransactions([]); }
  }, [storageKey]);
  useEffect(() => {
    if (!storageKey) return;
    // Load above and save below run after render; scope tagging avoids cross-wallet persistence.
    const timer = setTimeout(() => {
      try { localStorage.setItem(storageKey, JSON.stringify({ favorites, transactions })); } catch { /* Storage is optional. */ }
    }, 100);
    return () => clearTimeout(timer);
  }, [storageKey, favorites, transactions]);
  const updateActivity = useCallback((key: string, update: (rows: SavedTransaction[]) => SavedTransaction[]) => {
    if (activeStorageKey.current === key) { setTransactions(update); return; }
    // A submitted transaction still belongs to its original account after a wallet switch.
    if (key) try {
      const saved = JSON.parse(localStorage.getItem(key) || "{}");
      localStorage.setItem(key, JSON.stringify({ ...saved, transactions: update(validTransactions(saved.transactions)) }));
    } catch { /* Activity persistence is optional; never alter the current account's view. */ }
  }, []);
  const record = useCallback((progress: Progress, kind: string) => {
    if (!progress.hash || !/^0x[\da-f]{64}$/i.test(progress.hash)) return;
    const hash = progress.hash;
    const entry: SavedTransaction = { hash, kind: progress.stage === "approval_confirming" ? "approval" : kind, at: Date.now(), status: progress.transactionStatus ?? "pending" };
    updateActivity(storageKey, rows => [entry, ...rows.filter(row => row.hash !== hash && row.hash !== progress.replacedHash)].slice(0, 50));
  }, [storageKey, updateActivity]);
  const completed = useCallback(async (result: ExecutionResult, kind: string) => {
    updateActivity(storageKey, rows => [{ hash: result.hash, kind, at: Date.now(), status: "confirmed" as const, block: result.blockNumber }, ...rows.filter(row => row.hash !== result.hash && row.hash !== result.replacedHash)].slice(0, 50));
    if (activeStorageKey.current !== storageKey) return;
    setNotice(`${kind === "create" ? "Portfolio created" : "Transaction confirmed"} · ${short(result.hash)}`);
    await refresh(result.blockNumber);
    if (result.createdVault) { setDetail(result.createdVault); setTab("discover"); }
  }, [refresh, storageKey, updateActivity]);
  useEffect(() => {
    if (!provider || !transactions.some(t => t.status === "pending")) return;
    let active = true;
    const check = async () => {
      const receipts = await Promise.all(transactions.filter(t => t.status === "pending").map(async row => {
        try { return { hash: row.hash, receipt: await provider.getTransactionReceipt(row.hash) }; } catch { return { hash: row.hash, receipt: null }; }
      }));
      if (!active) return;
      const ready = receipts.filter(r => r.receipt);
      if (ready.length) {
        setTransactions(rows => rows.map(row => { const result = ready.find(r => r.hash === row.hash)?.receipt; return result ? { ...row, status: result.status === 1 ? "confirmed" : "reverted", block: result.blockNumber } : row; }));
        await refresh(Math.max(...ready.map(r => r.receipt!.blockNumber)));
      }
    };
    void check(); const timer = setInterval(() => void check(), 12_000);
    return () => { active = false; clearInterval(timer); };
  }, [provider, transactions, refresh]);
  const act = async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { setNotice(errorMessage(e)); } };
  const navigate = (next: typeof tab) => { setTab(next); setDetail(undefined); };
  const context: LiveUiContext | undefined = backend && snapshot ? { backend, snapshot, wallet, metadataUpload: !!configuration?.metadataUpload, refresh, notify: setNotice, progress: record, completed } : undefined;
  const market = snapshot?.markets.find(m => m.vault.toLowerCase() === detail?.toLowerCase());
  const visible = snapshot?.markets.filter(m => (tab !== "holdings" || (m.userShares ?? 0n) > 0n) && (tab !== "favorites" || favorites.includes(m.token.address.toLowerCase())) && `${m.token.name} ${m.token.symbol} ${m.token.address} ${m.creator}`.toLowerCase().includes(query.toLowerCase())) ?? [];
  const venueName = configuration?.venue === "clanker" ? "Clanker" : "Bankr";

  return <div data-fusion-root="" data-live-app="" className="min-h-screen bg-[#050606] text-white">
    <style>{FUSION_MOTION_CSS}</style>
    <header className="sticky top-0 z-30 border-b border-white/10 bg-[#050606]/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-4">
        <button className="flex items-center gap-2 text-2xl font-black tracking-tighter" onClick={() => navigate("discover")}><FusionMark className="h-9 w-9 text-[#D0FF00]" />FUSION<span className="ml-2 hidden text-xs font-normal tracking-normal text-neutral-500 sm:inline">on {venueName}</span></button>
        <div className="flex items-center gap-2"><StatusBadge>{configuration?.manifest?.chainId === 31337 ? "Local test chain" : "Base"}</StatusBadge>{wallet.wrongNetwork ? <Button size="sm" onClick={() => void act(wallet.switchChain)}>Switch network</Button> : <Button size="sm" variant="outline" onClick={() => wallet.connected ? wallet.disconnect() : void act(wallet.connect)}><Wallet className="h-4 w-4" />{wallet.account ? short(wallet.account) : "Connect wallet"}</Button>}</div>
      </div>
      <nav className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4 pb-3" aria-label="Main navigation">{(["discover", "launch", "holdings", "favorites", "activity"] as const).map(next => <button key={next} onClick={() => navigate(next)} aria-current={next === tab ? "page" : undefined} className={`rounded-md px-3 py-2 text-xs font-bold uppercase tracking-wide ${next === tab ? "bg-[#D0FF00] text-black" : "text-neutral-400 hover:bg-white/5"}`}>{next}</button>)}</nav>
    </header>
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-6 pb-28">
      {configError && <Alert tone="danger">{configError}</Alert>}
      {!configuration && !configError && <div className="grid min-h-[50vh] place-items-center"><FusionLoader className="h-36 w-36" /><span className="sr-only">Loading deployment configuration</span></div>}
      {configuration && !configuration.configured && <Panel title={`Fusion on ${venueName}`}><div className="max-w-2xl space-y-4"><h1 className="text-3xl font-black">Ready to connect your deployment.</h1><p className="leading-7 text-neutral-400">This package includes the live wallet, portfolio, trading, rewards, and launch integration. Configure your deployed Fusion contracts to open the market.</p><Alert tone="warning">{configuration.message}</Alert><ol className="list-decimal space-y-2 pl-5 text-sm text-neutral-300"><li>Compile and deploy the contracts using the included deployment script.</li><li>Run the root import script with the confirmed deployment receipt.</li><li>Set the server RPC in the frontend environment file and restart.</li></ol></div></Panel>}
      {configuration?.configured && !snapshot && !error && <Panel><div className="flex items-center gap-4"><FusionLoader className="h-24 w-24" /><div><h2 className="font-bold">Reading Fusion markets</h2><p className="mt-1 text-sm text-neutral-500">Loading the factory registry and current vault state.</p></div></div></Panel>}
      {error && <Alert tone="danger">{error}<Button className="ml-3" variant="outline" size="sm" onClick={() => void refresh()} disabled={busy}>Retry</Button></Alert>}
      {wallet.wrongNetwork && <Alert tone="warning">Switch your wallet to the configured network to prepare or sign a transaction.</Alert>}
      {snapshot && context && <>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500"><span>{snapshot.markets.length} Fusion markets · block {snapshot.block.number.toLocaleString()} · {snapshot.account ? `wallet ${short(snapshot.account)}` : "public view"}</span><button className="flex items-center gap-1 text-neutral-300" onClick={() => void refresh()} disabled={busy}><RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />Refresh</button></div>
        {snapshot.warnings.map((warning, i) => <Alert key={i} tone="warning">{warning.message}</Alert>)}
        {tab === "launch" ? <LaunchView key={storageKey} ctx={context} /> : tab === "activity" ? <Panel title="Wallet activity"><p className="mb-4 text-sm text-neutral-500">Transactions submitted from this browser for this account and deployment. Pending receipts are checked after reopening the app.</p>{transactions.length ? <div className="divide-y divide-white/10">{transactions.map(tx => <div key={tx.hash} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"><span className="capitalize">{tx.kind.replaceAll(/([A-Z])/g, " $1")}</span><ExplorerLink chainId={snapshot.chainId} hash={tx.hash} /><StatusBadge tone={tx.status === "reverted" ? "danger" : tx.status === "confirmed" ? "success" : "warning"}>{tx.status}</StatusBadge></div>)}</div> : <p className="text-sm text-neutral-400">No transactions recorded for this account.</p>}</Panel> : market ? <MarketDetail key={`${storageKey}:${market.vault}`} ctx={context} market={market} onBack={() => setDetail(undefined)} /> : <>
          {tab === "discover" && <Panel><div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-end"><div><p className="mb-3 text-xs font-bold uppercase tracking-[0.2em] text-[#D0FF00]">Community markets · {venueName}</p><h1 className="max-w-xl text-4xl font-black leading-tight tracking-tight sm:text-5xl">Trade together.<br />Accumulate together.</h1><p className="mt-4 max-w-xl text-sm leading-6 text-neutral-400">Explore portfolios backed by real token baskets. Trading activity funds their community vaults.</p></div><Button onClick={() => navigate("launch")}><Rocket className="h-4 w-4" />Create a market</Button></div></Panel>}
          <div className="grid gap-3 sm:grid-cols-3"><Stat label="Your settlement balance" value={amount(snapshot.quoteBalance, snapshot.quote)} /><Stat label="Your markets" value={snapshot.markets.filter(m => (m.userShares ?? 0n) > 0n).length} /><Stat label="Gas balance" value={amount(snapshot.nativeBalance, { decimals: 18, symbol: "ETH" })} /></div>
          <div className="flex items-center gap-3"><Search className="h-5 w-5 text-neutral-500" /><Input aria-label="Search Fusion markets" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search name, symbol, token or creator" /></div>
          {visible.length ? <div className="grid gap-4 md:grid-cols-2">{visible.map(m => <Panel key={m.vault} className="transition-colors hover:border-lime-400/40"><div className="flex items-start justify-between gap-3"><button className="flex min-w-0 items-center gap-3 text-left" onClick={() => setDetail(m.vault)}><div className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-[#D0FF00] text-black"><Layers className="h-6 w-6" /></div><div><h2 className="break-words text-lg font-black">{m.token.name}</h2><p className="font-mono text-xs text-neutral-500">{m.token.symbol} · {m.assets.length} assets</p></div></button><button aria-label={favorites.includes(m.token.address.toLowerCase()) ? "Remove favorite" : "Add favorite"} onClick={() => setFavorites(rows => rows.includes(m.token.address.toLowerCase()) ? rows.filter(a => a !== m.token.address.toLowerCase()) : [...rows, m.token.address.toLowerCase()])}><Star className={`h-5 w-5 ${favorites.includes(m.token.address.toLowerCase()) ? "fill-lime-300 text-lime-300" : "text-neutral-500"}`} /></button></div><div className="mt-4 grid grid-cols-2 gap-3"><Stat label="Outstanding" value={amount(m.outstanding, m.token)} /><Stat label="Your shares" value={amount(m.userShares, m.token)} /></div><p className="mt-3 truncate text-xs text-neutral-500">Basket: {m.assets.map(a => a.symbol).join(" · ")}</p><div className="mt-4 flex items-center justify-between"><span className="text-xs text-neutral-500">Creator {short(m.creator)}</span><Button size="sm" variant="outline" onClick={() => setDetail(m.vault)}>Open market</Button></div></Panel>)}</div> : <Panel><h2 className="font-bold">{tab === "holdings" ? "No portfolio shares in this wallet" : tab === "favorites" ? "No favorites yet" : query ? "No matching markets" : "The first market starts here"}</h2><p className="mt-2 text-sm text-neutral-500">{tab === "discover" ? "Discover lists portfolios registered by this Fusion factory. Create a portfolio to add it here." : "Open a market to explore its basket and available actions."}</p></Panel>}
        </>}
      </>}
      <footer className="flex flex-wrap justify-between gap-3 border-t border-white/10 pt-5 text-xs text-neutral-600"><span>Fusion · {venueName} integration</span>{configuration?.manifest && <ExplorerLink chainId={configuration.manifest.chainId} hash={configuration.manifest.contracts.factory}>Fusion factory</ExplorerLink>}</footer>
    </main>
    {notice && <div role="status" className="fixed bottom-5 right-4 z-50 max-w-md rounded-lg border border-lime-400/30 bg-[#111610] p-4 text-sm shadow-xl"><span>{notice}</span><button aria-label="Dismiss notification" className="ml-4" onClick={() => setNotice("")}>×</button></div>}
  </div>;
}

function MarketDetail({ ctx, market, onBack }: { ctx: LiveUiContext; market: LiveMarket; onBack(): void }) {
  const quote = ctx.snapshot.quote;
  const [mark, setMark] = useState<{ block: string; value: SpotValuation }>();
  const [markError, setMarkError] = useState("");
  useEffect(() => {
    let active = true; setMarkError("");
    void readSpotValuation(ctx.backend.provider, ctx.backend.manifest, ctx.snapshot.quote, market, ctx.snapshot.block)
      .then(value => { if (active) setMark({ block: ctx.snapshot.block.hash, value }); })
      .catch(error => { if (active) setMarkError(errorMessage(error)); });
    return () => { active = false; };
  }, [ctx.backend, ctx.snapshot.block.hash, ctx.snapshot.quote, market]);
  const valuation = mark?.block === ctx.snapshot.block.hash ? mark.value : undefined;
  const spot = (raw?: bigint) => !valuation && !markError ? "Reading…" : raw === undefined ? "Unavailable" : amount(raw, quote);
  return <div className="space-y-4"><button onClick={onBack} className="flex items-center gap-2 text-sm text-neutral-400"><ArrowLeft className="h-4 w-4" />All markets</button><Panel><div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-xs font-bold uppercase tracking-widest text-lime-300">{market.venue} · community portfolio</p><h1 className="mt-2 text-3xl font-black">{market.token.name}</h1><p className="mt-2 text-sm text-neutral-500">{market.token.symbol} · creator <ExplorerLink chainId={ctx.snapshot.chainId} hash={market.creator} /></p></div><ExplorerLink chainId={ctx.snapshot.chainId} hash={market.token.address}>Token contract</ExplorerLink></div><div className="mt-5 grid gap-3 sm:grid-cols-3"><Stat label="Outstanding shares" value={amount(market.outstanding, market.token)} /><Stat label="Unissued inventory" value={amount(market.inventory, market.token)} /><Stat label="Your balance" value={amount(market.userShares, market.token)} /></div></Panel>
    {market.warnings.map((issue, i) => <Alert key={i} tone="warning">{issue.message}</Alert>)}
    <Panel title="Current spot values"><div className="grid gap-3 sm:grid-cols-3"><Stat label="NAV per share" value={spot(valuation?.navQuote)} /><Stat label="Pool price per share" value={spot(valuation?.poolPriceQuote)} /><Stat label="Total backing" value={spot(valuation?.backingQuote)} /></div><p className="mt-3 text-xs leading-5 text-neutral-500">Values are in {quote.symbol}, from active V4 pools at block {ctx.snapshot.block.number.toLocaleString()}. They exclude trading fees and price impact. The transaction preview supplies executable limits. USD prices and historical returns require a separate data source.</p>{markError && <p className="mt-2 text-xs text-amber-300">Spot values are temporarily unavailable.</p>}{valuation && valuation.warnings.length > 1 && <details className="mt-3 text-xs text-neutral-400"><summary className="cursor-pointer">Valuation details</summary>{valuation.warnings.filter(w => w.code !== "SPOT_MARK_ONLY").map((warning, i) => <p key={i} className="mt-2">{warning.message}</p>)}</details>}</Panel>
    <div className="grid items-start gap-4 lg:grid-cols-[1.2fr_1fr]"><div className="space-y-4"><Panel title="Community vault"><div className="divide-y divide-white/10">{market.assets.map((asset, i) => <div key={asset.address} className="flex flex-wrap justify-between gap-2 py-3 text-sm"><div><span className="font-semibold">{asset.symbol}</span><div className="mt-1 text-xs text-neutral-500"><ExplorerLink chainId={ctx.snapshot.chainId} hash={asset.address} /></div></div><div className="text-right"><span className="font-mono">{amount(market.collateral[i], asset)}</span><p className="mt-1 text-xs text-neutral-500">{spot(valuation?.assetValuesQuote[i])}</p></div></div>)}</div><div className="mt-4 grid gap-3 sm:grid-cols-2"><Stat label="Accumulation cash" value={amount(market.accumulationCash + market.pending.accumulation, quote)} /><Stat label="Retirement cash" value={amount(market.retirementCash + market.pending.retirement, quote)} /></div><p className="mt-3 text-xs leading-5 text-neutral-500">Backing uses recorded collateral and strategy cash. Creator credit and venue fees not yet received are excluded.</p></Panel><TreasuryView ctx={ctx} market={market} /><RewardsView ctx={ctx} market={market} /></div><TradeView ctx={ctx} market={market} /></div>
  </div>;
}

function useAction(ctx: LiveUiContext, prepare: () => Promise<PreparedAction>) {
  const [plan, setPlan] = useState<PreparedAction>();
  const [progress, setProgress] = useState<Progress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  useEffect(() => () => { sequence.current++; }, []);
  const run = async (fn: (revision: number) => Promise<void>) => {
    const revision = ++sequence.current; setBusy(true); setError("");
    try { await fn(revision); } catch (e) { if (revision === sequence.current) setError(errorMessage(e)); }
    finally { if (revision === sequence.current) { setBusy(false); setProgress(undefined); } }
  };
  const build = () => run(async revision => { setPlan(undefined); const next = await prepare(); if (revision === sequence.current) setPlan(next); });
  const approve = () => run(async revision => { if (!plan) return; setPlan(undefined); await ctx.backend.approve(plan, p => { setProgress(p); ctx.progress(p, "approval"); }); const next = await prepare(); if (revision === sequence.current) setPlan(next); await ctx.refresh(); });
  const execute = () => run(async revision => { if (!plan) return; setPlan(undefined); const result = await ctx.backend.execute(plan, p => { setProgress(p); ctx.progress(p, plan.kind); }); if (revision === sequence.current) setPlan(undefined); await ctx.completed(result, plan.kind); });
  return { plan, progress, busy, error, build, approve, execute, clear: () => { sequence.current++; setPlan(undefined); setError(""); setBusy(false); } };
}

function WalletPrompt({ ctx }: { ctx: LiveUiContext }) {
  return <Button onClick={() => void (ctx.wallet.wrongNetwork ? ctx.wallet.switchChain() : ctx.wallet.connect()).catch(e => ctx.notify(errorMessage(e)))}>{ctx.wallet.wrongNetwork ? "Switch network" : "Connect wallet"}</Button>;
}

function TradeView({ ctx, market }: { ctx: LiveUiContext; market: LiveMarket }) {
  const [kind, setKind] = useState<"poolBuy" | "poolSell" | "depositQuote" | "redeemQuote" | "depositInKind" | "redeemInKind">("poolBuy");
  const [input, setInput] = useState("1");
  const [maximum, setMaximum] = useState("100");
  const [slip, setSlip] = useState("1");
  const inputToken = kind === "poolBuy" ? ctx.snapshot.quote : market.token;
  const ready = !!ctx.snapshot.account && !ctx.wallet.wrongNetwork;
  const prepare = async () => {
    const account = ctx.snapshot.account; if (!account) throw new Error("Connect a wallet on the configured network.");
    const raw = parseTokenAmount(input, inputToken.decimals);
    const slippageBps = Number(parseTokenAmount(slip, 2));
    if (slippageBps < 0 || slippageBps > 2000) throw new Error("Slippage must be between 0% and 20%.");
    if (kind === "poolBuy" || kind === "poolSell") return ctx.backend.quoteAction(account, { kind, vault: market.vault, amountIn: raw, minOut: 0n }, slippageBps);
    if (kind === "redeemQuote") return ctx.backend.quoteAction(account, { kind, vault: market.vault, shares: raw, minQuote: 0n }, slippageBps);
    const request: ActionRequest = kind === "depositQuote" ? { kind, vault: market.vault, shares: raw, maxQuote: parseTokenAmount(maximum, ctx.snapshot.quote.decimals) } : { kind, vault: market.vault, shares: raw };
    return ctx.backend.prepareAction(account, request);
  };
  const action = useAction(ctx, prepare);
  const set = (fn: () => void) => { action.clear(); fn(); };
  return <div className="space-y-4"><Panel title="Trade this market" className="space-y-4"><Select label="Action" value={kind} disabled={action.busy} onChange={v => set(() => setKind(v as typeof kind))}><option value="poolBuy">Buy from pool</option><option value="poolSell">Sell to pool</option><option value="depositQuote">Issue shares with {ctx.snapshot.quote.symbol}</option><option value="redeemQuote">Redeem shares for {ctx.snapshot.quote.symbol}</option><option value="depositInKind">Issue shares with basket assets</option><option value="redeemInKind">Redeem shares into basket assets</option></Select><Field label={kind === "poolBuy" ? `Spend (${inputToken.symbol})` : `Shares (${market.token.symbol})`} value={input} disabled={action.busy} onChange={v => set(() => setInput(v))} />
      {kind === "depositQuote" && <Field label={`Maximum total spend (${ctx.snapshot.quote.symbol})`} value={maximum} disabled={action.busy} onChange={v => set(() => setMaximum(v))} hint="Includes basket acquisition and strategy cash. The vault refunds unspent settlement tokens." />}
      {["poolBuy", "poolSell", "redeemQuote"].includes(kind) && <Field label="Slippage limit (%)" value={slip} disabled={action.busy} onChange={v => set(() => setSlip(v))} />}
      {kind.includes("InKind") && <p className="text-xs leading-5 text-neutral-500">The preview uses the vault’s exact basket quantities and strategy cash. No pool swap is required.</p>}
      <p className="text-xs text-neutral-500">Available: {amount(kind === "poolBuy" || kind === "depositQuote" ? ctx.snapshot.quoteBalance : market.userShares, kind === "poolBuy" || kind === "depositQuote" ? ctx.snapshot.quote : market.token)}</p>
      {ready ? <Button className="w-full" disabled={action.busy || !!ctx.snapshot.warnings.find(w => w.code === "STALE")} loading={action.busy} onClick={() => void action.build()}>Preview transaction</Button> : <WalletPrompt ctx={ctx} />}
      {action.error && <Alert tone="danger">{action.error}</Alert>}<ProgressNotice progress={action.progress} />
    </Panel>{action.plan && <PlanReview plan={action.plan} snapshot={ctx.snapshot} busy={action.busy} onApprove={() => void action.approve()} onExecute={() => void action.execute()} onRefresh={() => void action.build()} />}</div>;
}

function TreasuryView({ ctx, market }: { ctx: LiveUiContext; market: LiveMarket }) {
  const [kind, setKind] = useState<"claimRevenue" | "forwardRevenue" | "forwardNativeRevenue" | "accumulate" | "retire">("claimRevenue");
  const [scale, setScale] = useState("0.001");
  const [budget, setBudget] = useState("1");
  const action = useAction(ctx, async () => {
    if (!ctx.snapshot.account) throw new Error("Connect a wallet first.");
    const request: ActionRequest = kind === "accumulate" ? { kind, vault: market.vault, scaleWad: parseTokenAmount(scale, 18) } : kind === "retire" ? { kind, vault: market.vault, budget: parseTokenAmount(budget, ctx.snapshot.quote.decimals) } : { kind, vault: market.vault };
    return ctx.backend.prepareAction(ctx.snapshot.account, request);
  });
  return <Panel title="Treasury" className="space-y-4"><div className="grid grid-cols-2 gap-3"><Stat label="Unclaimed venue revenue" value={market.unclaimedRevenue === null ? "Unavailable" : amount(market.unclaimedRevenue, ctx.snapshot.quote)} /><Stat label="Creator credit" value={amount(market.creatorCredit + market.pending.creator, ctx.snapshot.quote)} /></div><div className="text-xs leading-6 text-neutral-400"><p>Net vault revenue: accumulation {(100 * market.revenue.accumulation / market.revenue.denominator).toFixed(2)}% · retirement {(100 * market.revenue.retirement / market.revenue.denominator).toFixed(2)}% · creator {(100 * (market.revenue.denominator - market.revenue.accumulation - market.revenue.retirement) / market.revenue.denominator).toFixed(2)}%.</p><p>These percentages apply after the native protocol, holder and liquidity allocations.</p></div>
    <Select label="Treasury action" value={kind} disabled={action.busy} onChange={value => { action.clear(); setKind(value as typeof kind); }}><option value="claimRevenue">Collect venue revenue</option><option value="forwardRevenue">Pay creator credit</option><option value="forwardNativeRevenue">Forward received ETH to creator</option><option value="accumulate">Accumulate basket assets</option><option value="retire">Retire shares into inventory</option></Select>
    {kind === "accumulate" && <Field label="Basket expansion factor" hint="0.001 buys 0.1% of the current basket, subject to cash and oracle limits." value={scale} disabled={action.busy} onChange={value => { action.clear(); setScale(value); }} />}
    {kind === "retire" && <Field label={`Retirement budget (${ctx.snapshot.quote.symbol})`} value={budget} disabled={action.busy} onChange={value => { action.clear(); setBudget(value); }} />}
    {(kind === "accumulate" || kind === "retire") && <p className="text-xs leading-5 text-neutral-500">Preview checks the contract’s independent V3 reference, available liquidity and cooldown. A new native pool may not yet have a suitable reference market.</p>}
    {(kind === "forwardRevenue" || kind === "forwardNativeRevenue") && <p className="text-xs text-neutral-500">Funds always go to the portfolio’s immutable creator, {short(market.creator)}.</p>}
    {ctx.snapshot.account ? <Button variant="outline" disabled={action.busy} loading={action.busy} onClick={() => void action.build()}>Check and preview</Button> : <WalletPrompt ctx={ctx} />}
    {action.error && <Alert tone="danger">{action.error}</Alert>}<ProgressNotice progress={action.progress} />{action.plan && <PlanReview plan={action.plan} snapshot={ctx.snapshot} busy={action.busy} onApprove={() => void action.approve()} onExecute={() => void action.execute()} onRefresh={() => void action.build()} />}
  </Panel>;
}

function RewardsView({ ctx, market }: { ctx: LiveUiContext; market: LiveMarket }) {
  const [rewards, setRewards] = useState<HolderRewards>();
  const [readError, setReadError] = useState("");
  useEffect(() => {
    let active = true; setRewards(undefined); setReadError("");
    if (ctx.snapshot.account && ctx.backend.venue?.readRewards) {
      void ctx.backend.venue.readRewards({ provider: ctx.backend.provider, manifest: ctx.backend.manifest, account: ctx.snapshot.account }, market.token.address, ctx.snapshot.block)
        .then(value => { if (active) setRewards(value); }).catch(error => { if (active) setReadError(errorMessage(error)); });
    }
    return () => { active = false; };
  }, [ctx.backend, ctx.snapshot.account, ctx.snapshot.block.hash, market.token.address]);
  const action = useAction(ctx, async () => {
    if (!ctx.snapshot.account) throw new Error("Connect your wallet first.");
    return ctx.backend.prepareAction(ctx.snapshot.account, { kind: "claimRewards", vault: market.vault });
  });
  return <Panel title="Holder rewards" className="space-y-3">{!ctx.snapshot.account ? <WalletPrompt ctx={ctx} /> : <>{readError && <Alert tone="warning">{readError}</Alert>}{rewards ? <>{rewards.rewards.map(row => <Stat key={row.token.address} label={`Claimable ${row.token.symbol}`} value={amount(row.amount, row.token)} />)}{rewards.rewards.length === 0 && <p className="text-sm text-neutral-500">No holder reward balance is available for this market.</p>}{rewards.excluded && <Alert tone="warning">This address is excluded from native holder rewards.</Alert>}{rewards.warnings?.map((warning, i) => <Alert key={i} tone="warning">{warning.message}</Alert>)}<Button variant="outline" disabled={action.busy || !rewards.rewards.some(r => r.amount > 0n)} onClick={() => void action.build()}>Preview reward claim</Button></> : !readError && <p className="text-sm text-neutral-500">Reading native reward balances…</p>}</>}{action.error && <Alert tone="danger">{action.error}</Alert>}<ProgressNotice progress={action.progress} />{action.plan && <PlanReview plan={action.plan} snapshot={ctx.snapshot} busy={action.busy} onApprove={() => void action.approve()} onExecute={() => void action.execute()} onRefresh={() => void action.build()} />}<p className="text-xs leading-5 text-neutral-500">Holder rewards are separate from creator credit and the community vault’s treasury.</p></Panel>;
}
