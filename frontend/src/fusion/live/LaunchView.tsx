"use client";
import { useEffect, useRef, useState } from "react";
import { getAddress, keccak256, randomBytes, toUtf8Bytes, hexlify } from "ethers";
import { Plus, Trash2 } from "lucide-react";
import { Alert, Button } from "@/src/ui";
import type { LiveUiContext } from "./LiveApp";
import { amount, Field, Panel, ProgressNotice, Select } from "./components";
import { errorMessage, formatTokenAmount, parseTokenAmount } from "./units";
import { resolveAssetRoute } from "./selectedVenue";
import type { Address, LaunchDraft, PoolKey, Progress, TokenMeta } from "./types";

interface BasketRow { token: TokenMeta; amount: string; verifiedRoute?: PoolKey[] | null }
interface SearchAsset { token: Address; name: string | null; symbol: string | null; hidden: boolean }
interface Form {
  name: string; symbol: string; description: string; image: string; website: string; metadataURI: string;
  mode: "withQuote" | "inKind"; seed: string; minCreator: string; poolShares: string; quoteBudget: string; maxQuote: string;
  buyFee: string; sellFee: string; holders: string; autoLp: string; accumulation: string; retirement: string; minStrategy: string;
  minimumHolding: string; antiSnipe: boolean; startFdvUsd: string; startTick: string; curveId: string; devBuyMinOut: string; authorizations: string;
}
export function LaunchView({ ctx }: { ctx: LiveUiContext }) {
  const manifest = ctx.backend.manifest, quote = ctx.snapshot.quote;
  const initial = (): Form => {
    const cap = BigInt(manifest.maxSupply), seed = cap / 10n, creator = cap / 100n;
    return { name: "", symbol: "", description: "", image: "", website: "", metadataURI: "", mode: "withQuote",
      seed: formatTokenAmount(seed, 18), minCreator: formatTokenAmount(creator, 18), poolShares: formatTokenAmount(seed - creator, 18),
      quoteBudget: "0", maxQuote: "1000", buyFee: "1", sellFee: "1", holders: "10", autoLp: "10", accumulation: "25", retirement: "25", minStrategy: "1",
      minimumHolding: formatTokenAmount(cap / 10000n, 18), antiSnipe: false, startFdvUsd: "", startTick: "", curveId: "0", devBuyMinOut: "0", authorizations: "" };
  };
  const [form, setForm] = useState<Form>(initial);
  const [rows, setRows] = useState<BasketRow[]>([]);
  const [addressInput, setAddressInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchAsset[]>([]);
  const [searchMessage, setSearchMessage] = useState("");
  const searchVersion = useRef(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress>();
  const [autoMetadata, setAutoMetadata] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const revision = useRef(0);
  const key = `fusion.launch.v3:${manifest.chainId}:${manifest.contracts.factory.toLowerCase()}:${ctx.snapshot.account?.toLowerCase() || "public"}`;
  const knownRoute = (token: Address): PoolKey[] | undefined => {
    if (token.toLowerCase() === quote.address.toLowerCase()) return [];
    const configured = manifest.assets?.find(a => a.address.toLowerCase() === token.toLowerCase());
    if (configured?.routes?.length) return configured.routes;
    const fusion = ctx.snapshot.markets.find(m => m.token.address.toLowerCase() === token.toLowerCase());
    return fusion ? [fusion.pool] : undefined;
  };
  const readRow = async (address: Address, quantity: string): Promise<BasketRow> => {
    const token = await ctx.backend.readToken(address);
    const verifiedRoute = knownRoute(address) ?? await resolveAssetRoute(ctx.backend.provider, manifest, address);
    return { token, amount: quantity, verifiedRoute };
  };
  useEffect(() => {
    const version = ++revision.current; let active = true;
    setLoaded(false);
    void (async () => {
      try {
        const saved = JSON.parse(localStorage.getItem(key) || "null");
        if (saved?.form && Array.isArray(saved.rows) && saved.rows.length <= 10) {
          setForm({ ...initial(), ...saved.form, mode: "withQuote", authorizations: "" });
          setAutoMetadata(saved.autoMetadata === true);
          // Re-read metadata and routes; saved browser data cannot supply decimals or pool keys.
          const restored = await Promise.all(saved.rows.map((row: { token: TokenMeta; amount: string }) => readRow(getAddress(row.token.address) as Address, String(row.amount))));
          if (active && revision.current === version) setRows(restored);
        }
      } catch { if (active && revision.current === version) setError("Saved basket could not be restored. Add its assets again."); }
      finally { if (active && revision.current === version) setLoaded(true); }
    })();
    return () => { active = false; revision.current++; searchVersion.current++; };
  }, [key, ctx.backend]); // Form defaults are read only when entering a deployment/account.
  useEffect(() => {
    if (!loaded) return;
    try { localStorage.setItem(key, JSON.stringify({ form: { ...form, authorizations: "" }, rows, autoMetadata })); } catch { /* Optional local draft. */ }
  }, [form, rows, key, loaded, autoMetadata]);
  const invalidate = () => { revision.current++; setError(""); };
  const change = (patch: Partial<Form>) => {
    invalidate();
    setForm(previous => ({ ...previous, ...(autoMetadata && !("metadataURI" in patch) ? { metadataURI: "" } : {}), ...patch }));
    if (autoMetadata) setAutoMetadata(false);
  };
  const changeRows = (next: BasketRow[]) => { invalidate(); setRows(next); if (autoMetadata) { setForm(p => ({ ...p, metadataURI: "" })); setAutoMetadata(false); } };
  const addAsset = async (input = addressInput) => {
    if (busy || adding || !loaded) return;
    const version = ++revision.current;
    setAdding(true); setError("");
    try {
      const address = getAddress(input) as Address;
      if (rows.length >= 10) throw new Error("A portfolio supports at most ten basket assets.");
      if (rows.some(r => r.token.address.toLowerCase() === address.toLowerCase())) throw new Error("This asset is already selected.");
      const row = await readRow(address, "1");
      if (version !== revision.current) return;
      setRows(previous => previous.some(r => r.token.address.toLowerCase() === address.toLowerCase()) ? previous : [...previous, row]);
      if (autoMetadata) { setForm(previous => ({ ...previous, metadataURI: "" })); setAutoMetadata(false); }
      setAddressInput("");
    } catch (e) { if (version === revision.current) setError(errorMessage(e)); }
    finally { if (version === revision.current) setAdding(false); }
  };
  const searchAssets = async () => {
    const version = ++searchVersion.current; setSearching(true); setSearchMessage("");
    try {
      const response = await fetch(`/api/assets?${new URLSearchParams({ q: search })}`);
      const page = await response.json();
      if (!response.ok || !Array.isArray(page.assets)) throw new Error(page.error || "Native asset search is unavailable.");
      if (version === searchVersion.current) {
        setSearchResults(page.assets);
        setSearchMessage(page.incomplete ? "The native index returned a partial page. You can also add an exact address." : page.assets.length ? "Selection rechecks the token and its route on chain." : "No native assets found. You can add an exact address below.");
      }
    } catch (e) { if (version === searchVersion.current) { setSearchResults([]); setSearchMessage(errorMessage(e)); } }
    finally { if (version === searchVersion.current) setSearching(false); }
  };
  const route = (token: Address): PoolKey[] => knownRoute(token) ?? rows.find(row => row.token.address.toLowerCase() === token.toLowerCase())?.verifiedRoute ?? [];
  const draft = (): LaunchDraft => {
    const sorted = [...rows].sort((a, b) => a.token.address.toLowerCase().localeCompare(b.token.address.toLowerCase()));
    if (!form.name.trim() || !form.symbol.trim() || form.name.length > 100 || form.symbol.length > 16) throw new Error("Enter a name and symbol (at most 100 and 16 characters).");
    if (!/^(ipfs:\/\/|https:\/\/)/i.test(form.metadataURI) || form.metadataURI.length > 2048) throw new Error("Publish metadata or supply its IPFS / HTTPS URI.");
    if (!sorted.length) throw new Error("Add at least one basket asset.");
    const accumulation = Number(parseTokenAmount(form.accumulation, 2)), retirement = Number(parseTokenAmount(form.retirement, 2));
    if (accumulation + retirement > 10000) throw new Error("Accumulation and retirement must total at most 100% of net vault revenue.");
    const holdersBps = Number(parseTokenAmount(form.holders, 2)), autoLpBps = Number(parseTokenAmount(form.autoLp, 2));
    if (holdersBps >= 10000 || (manifest.venue === "bankr" && holdersBps + autoLpBps >= 10000)) throw new Error("Native holder and LP allocations must leave a positive share for the Fusion vault.");
    const amounts = sorted.map(row => parseTokenAmount(row.amount, row.token.decimals));
    if (amounts.some(n => n <= 0n)) throw new Error("Every initial basket amount must be positive.");
    if (form.mode === "withQuote" && sorted.some(r => r.token.address.toLowerCase() !== quote.address.toLowerCase() && !route(r.token.address).length)) throw new Error("Some assets have no reviewed route. Choose in-kind funding or configure their routes before using settlement-token funding.");
    const quoteBudget = parseTokenAmount(form.quoteBudget, quote.decimals);
    const venueOptions: Record<string, unknown> = manifest.venue === "clanker" ? {
      buyTaxRate: parseTokenAmount(form.buyFee, 6), sellTaxRate: parseTokenAmount(form.sellFee, 6),
      dividendAllocationShare: parseTokenAmount(form.holders, 6), minimumDividendHolding: holdersBps ? parseTokenAmount(form.minimumHolding, 18) : 0n,
      antiSnipeEnabled: form.antiSnipe, metadataEditable: false,
    } : {
      poolShares: parseTokenAmount(form.poolShares, 18), curveId: form.curveId,
      buyFeePips: parseTokenAmount(form.buyFee, 4), sellFeePips: parseTokenAmount(form.sellFee, 4), holdersBps, autoLpBps,
      devBuyMinOut: parseTokenAmount(form.devBuyMinOut, 18),
      ...(form.startTick.trim() ? { expectedStartTick: Number(form.startTick) } : form.startFdvUsd.trim() ? { startFdvUsd: form.startFdvUsd } : {}),
    };
    if (manifest.venue === "clanker" && quoteBudget === 0n) throw new Error("Clanker requires a nonzero budget to purchase reserve inventory and creator shares.");
    if (manifest.venue === "bankr" && quoteBudget > 0n && BigInt(venueOptions.devBuyMinOut as bigint) === 0n) throw new Error("Set a positive minimum received for the optional initial buy.");
    if (form.authorizations.trim()) {
      const authorizations = JSON.parse(form.authorizations);
      for (const name of ["authorization", "priceAttestation"]) if (authorizations[name]) venueOptions[name] = authorizations[name];
    }
    return { name: form.name.trim(), symbol: form.symbol.trim().toUpperCase(), metadataURI: form.metadataURI.trim(), mode: "withQuote",
      seedShares: parseTokenAmount(form.seed, 18), minCreatorShares: parseTokenAmount(form.minCreator, 18), quoteBudget,
      maxQuote: form.mode === "withQuote" ? parseTokenAmount(form.maxQuote, quote.decimals) : undefined,
      basket: { assets: sorted.map(r => r.token.address), amounts, routes: sorted.map(r => route(r.token.address)) },
      revenue: { denominator: 10000, accumulation, retirement, minStrategyQuote: accumulation + retirement === 0 ? 0n : parseTokenAmount(form.minStrategy, quote.decimals) }, venueOptions };
  };
  const prepare = async (salt?: `0x${string}`) => {
    if (!ctx.snapshot.account) throw new Error("Connect a wallet on the configured network first.");
    return ctx.backend.prepareLaunch(ctx.snapshot.account, { ...draft(), ...(salt ? { salt } : {}) });
  };
  const run = async (fn: (version: number) => Promise<void>) => {
    if (busy || adding || !loaded) return;
    const version = ++revision.current; setBusy(true); setError("");
    try { await fn(version); } catch (e) { if (revision.current === version) setError(errorMessage(e)); }
    finally { if (revision.current === version) { setBusy(false); setProgress(undefined); } }
  };
  const publishMetadata = () => run(async version => {
    if (!ctx.snapshot.account) throw new Error("Connect your wallet before publishing metadata.");
    if (!form.name.trim() || !form.symbol.trim()) throw new Error("Complete the name and symbol first.");
    const metadata = { name: form.name.trim(), symbol: form.symbol.trim().toUpperCase(), description: form.description,
      ...(form.image ? { image: form.image } : {}), ...(form.website ? { external_url: form.website } : {}),
      properties: { protocol: "Fusion", venue: manifest.venue, chainId: manifest.chainId, factory: manifest.contracts.factory,
        basket: rows.map(row => ({ token: row.token.address, amount: parseTokenAmount(row.amount, row.token.decimals).toString(), decimals: row.token.decimals })),
        revenue: { accumulationPercent: form.accumulation, retirementPercent: form.retirement, basis: "net revenue received by the Fusion vault" } } };
    const account = getAddress(ctx.snapshot.account), timestamp = Date.now(), nonce = hexlify(randomBytes(32));
    const digest = keccak256(toUtf8Bytes(JSON.stringify(metadata)));
    const message = `Fusion metadata upload\nOrigin: ${window.location.origin}\nAccount: ${account}\nTimestamp: ${timestamp}\nNonce: ${nonce}\nHash: ${digest}`;
    setProgress({ stage: "validating", message: "Sign the metadata upload authorization in your wallet." });
    const signature = await (await ctx.wallet.signer()).signMessage(message);
    const response = await fetch("/api/metadata", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account, timestamp, nonce, signature, metadata }) });
    const result = await response.json(); if (!response.ok) throw new Error(result.error || "Metadata publishing failed.");
    if (version === revision.current) { setForm(previous => ({ ...previous, metadataURI: result.uri })); setAutoMetadata(true); }
  });
  const canPrepare = !!ctx.snapshot.account && !ctx.wallet.wrongNetwork;
  const selected = new Set(rows.map(r => r.token.address.toLowerCase()));
  const candidates = [...new Map([{ address: quote.address, label: quote.symbol }, ...(manifest.assets ?? []).map(a => ({ address: a.address, label: a.label || a.address })), ...ctx.snapshot.markets.map(m => ({ address: m.token.address, label: m.token.symbol }))].map(a => [a.address.toLowerCase(), a])).values()].filter(a => !selected.has(a.address.toLowerCase()));
  const field = (name: keyof Form, label: string, hint?: string) => <Field label={label} value={String(form[name])} hint={hint} disabled={busy} onChange={value => change({ [name]: value })} />;
  const launch = () => run(async version => {
    let next = await prepare();
    if (next.blockers.length) throw new Error(next.blockers.map(blocker => blocker.message).join(", "));
    if (next.simulation === "needs-approval") {
      await ctx.backend.approve(next, progress => { setProgress(progress); ctx.progress(progress, "approval"); });
      next = await prepare(next.nativePlan?.launchConfig.salt);
    }
    if (next.simulation !== "passed" || next.quoteOnly) throw new Error("The launch could not be simulated from the selected configuration.");
    const result = await ctx.backend.executeLaunch(next, progress => { setProgress(progress); ctx.progress(progress, "create"); });
    localStorage.removeItem(key);
    if (version === revision.current) await ctx.completed(result, "create");
  });
  const selectedConfiguration = <Panel title="Selected configuration" className="space-y-3 border-lime-400/20">
    <p className="text-sm text-neutral-400">The basket is acquired with {quote.symbol}. Launch preparation and simulation run automatically when you launch.</p>
    <div className="grid gap-3 text-sm sm:grid-cols-2">
      <div><p className="text-xs uppercase text-neutral-500">Basket funding</p><p className="font-semibold">{quote.symbol}</p></div>
      <div><p className="text-xs uppercase text-neutral-500">Initial shares</p><p className="font-semibold">{form.seed} {form.symbol || "shares"}</p></div>
      <div><p className="text-xs uppercase text-neutral-500">Creator minimum</p><p className="font-semibold">{form.minCreator} {form.symbol || "shares"}</p></div>
      <div><p className="text-xs uppercase text-neutral-500">USDC purchase budget</p><p className="font-semibold">{form.quoteBudget} {quote.symbol}</p></div>
      <div><p className="text-xs uppercase text-neutral-500">Maximum total spend</p><p className="font-semibold">{form.maxQuote} {quote.symbol}</p></div>
      <div><p className="text-xs uppercase text-neutral-500">Fees</p><p className="font-semibold">Buy {form.buyFee}% · Sell {form.sellFee}%</p></div>
      <div><p className="text-xs uppercase text-neutral-500">Holder allocation</p><p className="font-semibold">{form.holders}%</p></div>
      <div><p className="text-xs uppercase text-neutral-500">Vault revenue</p><p className="font-semibold">{form.accumulation}% accumulation · {form.retirement}% retirement</p></div>
      <div><p className="text-xs uppercase text-neutral-500">Strategy threshold</p><p className="font-semibold">{form.minStrategy} {quote.symbol}</p></div>
      {manifest.venue === "clanker" && <div><p className="text-xs uppercase text-neutral-500">Opening anti-snipe</p><p className="font-semibold">{form.antiSnipe ? "Enabled" : "Disabled"}</p></div>}
      {manifest.venue === "clanker" && <div><p className="text-xs uppercase text-neutral-500">Dividend threshold</p><p className="font-semibold">{form.minimumHolding} {form.symbol || "shares"}</p></div>}
      {manifest.venue === "bankr" && <div><p className="text-xs uppercase text-neutral-500">Native pool shares</p><p className="font-semibold">{form.poolShares} {form.symbol || "shares"}</p></div>}
      {manifest.venue === "bankr" && <div><p className="text-xs uppercase text-neutral-500">Curve / starting tick</p><p className="font-semibold">{form.curveId} · {form.startTick || "native default"}</p></div>}
    </div>
    <div className="border-t border-white/10 pt-3"><p className="mb-2 text-xs uppercase text-neutral-500">Basket assets</p><ul className="space-y-1 text-sm">{rows.map(row => <li key={row.token.address} className="flex justify-between gap-3"><span>{row.token.symbol}</span><span className="font-mono">{row.amount} · USDC route</span></li>)}</ul></div>
  </Panel>;
  return <fieldset disabled={adding || !loaded} className="min-w-0 space-y-4"><div><p className="text-xs font-bold uppercase tracking-widest text-lime-300">Create on {manifest.venue}</p><h1 className="mt-2 text-3xl font-black">Build a community market.</h1><p className="mt-2 text-sm text-neutral-500">Choose the basket and launch configuration. The app validates the selected values before signing.</p></div>
    <Panel title="1. Basket backing" className="space-y-4"><p className="text-sm font-semibold text-lime-300">Fund basket with {quote.symbol}</p><p className="text-xs leading-5 text-neutral-500">Enter the total initial collateral quantities. All initial outstanding shares, including pool-held shares, are backed by this basket.</p>
      {candidates.length > 0 && <Select label="Add a configured asset or Fusion portfolio" value="" disabled={busy || adding || rows.length >= 10} onChange={v => { if (v) void addAsset(v); }}><option value="">Choose an asset</option>{candidates.map(a => <option key={a.address} value={a.address}>{a.label}</option>)}</Select>}
      <div className="flex items-end gap-2"><div className="min-w-0 flex-1"><Field label={`Search ${manifest.venue} assets`} value={search} disabled={busy || searching} onChange={value => setSearch(value.slice(0, 64))} placeholder="Name, symbol or token address" /></div><Button variant="outline" disabled={busy || searching} loading={searching} onClick={() => void searchAssets()}>Search</Button></div>
      {searchMessage && <p className="text-xs leading-5 text-neutral-400">{searchMessage}</p>}
      {searchResults.length > 0 && <div className="max-h-64 overflow-auto rounded-lg border border-white/10">{searchResults.map(asset => <div key={asset.token} className="flex items-center justify-between gap-2 border-b border-white/5 p-3 text-sm"><div className="min-w-0"><p className="truncate font-semibold">{asset.symbol || "ERC20"} · {asset.name || "Native launch"}</p><p className="truncate font-mono text-xs text-neutral-500">{asset.token}</p>{asset.hidden && <p className="text-xs text-amber-300">Hidden in the native catalog</p>}</div><Button variant="outline" size="sm" disabled={busy || selected.has(asset.token.toLowerCase()) || rows.length >= 10} onClick={() => void addAsset(asset.token)}>{selected.has(asset.token.toLowerCase()) ? "Added" : "Add"}</Button></div>)}</div>}
      <div className="flex items-end gap-2"><div className="flex-1"><Field label="Add ERC20 by Base address" value={addressInput} onChange={setAddressInput} disabled={busy || adding} placeholder="0x…" /></div><Button variant="outline" disabled={busy || adding || rows.length >= 10 || !addressInput} onClick={() => void addAsset()} aria-label="Add basket asset"><Plus className="h-4 w-4" /></Button></div>
      <div className="space-y-3">{rows.map((row, i) => <div key={row.token.address} className="rounded-lg border border-white/10 p-3"><div className="flex items-end gap-3"><div className="flex-1"><Field label={`${row.token.symbol} · ${row.token.name}`} value={row.amount} disabled={busy} onChange={value => changeRows(rows.map((r, n) => n === i ? { ...r, amount: value } : r))} hint={`${row.token.decimals} decimals · ${row.token.address}`} /></div><Button variant="ghost" size="icon" disabled={busy} aria-label={`Remove ${row.token.symbol}`} onClick={() => changeRows(rows.filter((_, n) => n !== i))}><Trash2 className="h-4 w-4" /></Button></div>{row.token.address.toLowerCase() !== quote.address.toLowerCase() && !route(row.token.address).length && <p className="mt-2 text-xs text-amber-300">No reviewed USDC route is available for this asset.</p>}</div>)}</div>
    </Panel>
    <Panel title="2. Identity and metadata" className="space-y-4"><div className="grid gap-4 sm:grid-cols-2">{field("name", "Market name")}{field("symbol", "Symbol")}</div>{field("description", "Description")}{field("image", "Image URI", "Use an existing HTTPS or IPFS image.")}{field("website", "Website")}{field("metadataURI", "Metadata JSON URI", "Finalize the immutable disclosure before launching.")}{ctx.metadataUpload && <Button variant="outline" disabled={busy || !canPrepare} onClick={() => void publishMetadata()}>Publish metadata to IPFS</Button>}</Panel>
    <Panel title="3. Supply and launch funding" className="space-y-4"><p className="text-sm text-neutral-400">Fixed total supply: {amount(BigInt(manifest.maxSupply), { decimals: 18, symbol: form.symbol || "shares" })}.</p><div className="grid gap-4 sm:grid-cols-2">{field("seed", "Initial outstanding shares")}{field("minCreator", "Minimum creator shares")}</div>
      {manifest.venue === "clanker" ? <Alert tone="warning">Clanker starts with the supply in native liquidity. Your launch budget must buy the unissued reserve plus the minimum creator allocation, separately from funding the basket. Large reserves can require a substantial purchase.</Alert> : <>{field("poolShares", "Initial native pool allocation (shares)")}<p className="text-xs leading-5 text-neutral-500">The remaining supply is allocated to the vault, which separates unissued inventory from creator shares. Native launchpad allocation limits apply.</p></>}
      {field("quoteBudget", manifest.venue === "clanker" ? `Inventory purchase budget (${quote.symbol})` : `Optional initial buy (${quote.symbol})`)}
      {manifest.venue === "bankr" && field("devBuyMinOut", "Minimum shares from optional initial buy")}
      {form.mode === "withQuote" && field("maxQuote", `Maximum total spend (${quote.symbol})`, "Covers the basket acquisition and native purchase budget. Unspent settlement tokens are refunded.")}
      {manifest.venue === "bankr" && <>{field("startFdvUsd", "Initial market cap in USD (optional)", "Leave empty to use the native launchpad/curve default, resolved by the planner.")}{field("curveId", "Native curve ID")}{field("startTick", "Explicit starting tick (optional)", "Overrides the market-cap input; full native resolution must accept it.")}<label className="block space-y-2"><span>Launch authorization / price attestation, when required</span><textarea value={form.authorizations} disabled={busy} onChange={e => change({ authorizations: e.target.value })} placeholder={'{"authorization": {...}, "priceAttestation": {...}}'} className="h-28 w-full rounded-md border border-neutral-700 bg-black p-3 font-mono text-xs" /></label></>}
    </Panel>
    <Panel title="4. Fees and community revenue" className="space-y-4"><div className="grid gap-4 sm:grid-cols-2">{field("buyFee", "Native buy fee (%)")}{field("sellFee", "Native sell fee (%)")}{field("holders", "Holder allocation (%)", "Share of the applicable native creator-side remainder.")}{manifest.venue === "bankr" ? field("autoLp", "Native automatic LP allocation (%)") : field("minimumHolding", "Minimum shares to earn dividends")}</div><p className="text-xs leading-5 text-neutral-500">Native fees are permanent. Native protocol allocations apply before the revenue that reaches Fusion.</p>{manifest.venue === "clanker" && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.antiSnipe} disabled={busy} onChange={e => change({ antiSnipe: e.target.checked })} />Enable the native opening anti-snipe schedule</label>}<div className="grid gap-4 sm:grid-cols-3">{field("accumulation", "Net vault revenue to accumulation (%)")}{field("retirement", "Net vault revenue to retirement (%)")}{field("minStrategy", `Minimum strategy cash (${quote.symbol})`)}</div><p className="text-xs text-neutral-500">The remaining net vault revenue belongs to the creator. Retirement returns shares to inventory; it does not burn the fixed supply.</p></Panel>
    {selectedConfiguration}
    {error && <Alert tone="danger">{error}</Alert>}<ProgressNotice progress={progress} />
    <div className="flex flex-wrap gap-3">{canPrepare ? <Button loading={busy} disabled={busy || adding || !rows.length} onClick={() => void launch()}>Launch portfolio</Button> : <Button onClick={() => void (ctx.wallet.wrongNetwork ? ctx.wallet.switchChain() : ctx.wallet.connect()).catch(e => ctx.notify(errorMessage(e)))}>{ctx.wallet.wrongNetwork ? "Switch network" : "Connect wallet"}</Button>}<Button variant="ghost" disabled={busy} onClick={() => { invalidate(); setForm(initial()); setRows([]); setAutoMetadata(false); localStorage.removeItem(key); }}>Reset draft</Button></div>
  </fieldset>;
}
