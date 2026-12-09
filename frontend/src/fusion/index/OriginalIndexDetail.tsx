"use client";
import { useEffect, useRef, useState } from "react";
import { Interface, type Signer } from "ethers";
import { ArrowLeft } from "lucide-react";
import type { Address } from "../live/types";
import { errorMessage, formatTokenAmount } from "../live/units";
import type { IndexClient } from "./client";
import type { IndexMarket, IndexQuote } from "./types";
import { INDEX_VAULT_ABI } from "./abi";

const panel = "border border-white/[0.08] bg-[#0A0C0B] p-4 sm:p-5";
const field = "mt-2 h-11 w-full border border-white/15 bg-[#0A0C0B] px-3 font-mono text-sm text-white outline-none focus:border-[#B8F78A]/70 disabled:opacity-50";
const button = "h-10 border border-white/15 px-4 text-sm hover:border-white/30 disabled:opacity-40";
const primary = "h-11 border border-[#B8F78A]/40 bg-[#B8F78A] px-5 text-sm font-bold text-[#0A0C0B] disabled:opacity-40";
const usdc = (amount?: bigint) => amount === undefined ? "—" : `${formatTokenAmount(amount, 6)} USDC`;
const shares = (amount: bigint, symbol: string) => `${formatTokenAmount(amount, 18)} ${symbol}`;
const vaultInterface = new Interface(INDEX_VAULT_ABI);

export interface OriginalIndexDetailProps {
  client: IndexClient; vault: Address; account?: Address; wrongNetwork: boolean;
  signer(): Promise<Signer>;
  session(): Promise<{ account: Address; isCurrent(): boolean }>;
  onBack(): void;
  onConfirmed(): Promise<void>;
}

/** Deposit-model content inside the existing Fusion detail slot and visual system. */
export function OriginalIndexDetail({ client, vault, account, wrongNetwork, signer, session, onBack, onConfirmed }: OriginalIndexDetailProps) {
  const [market, setMarket] = useState<IndexMarket>(), [loading, setLoading] = useState(true), [refresh, setRefresh] = useState(0);
  const [error, setError] = useState(""), [progress, setProgress] = useState("");
  const [mode, setMode] = useState<"deposit" | "redeem" | "redeemInKind">("deposit");
  const [amount, setAmount] = useState("100"), [slippage, setSlippage] = useState("1");
  const [quote, setQuote] = useState<IndexQuote>(), [busy, setBusy] = useState(false);
  const generation = useRef(0), lock = useRef(false);
  useEffect(() => {
    let active = true; setLoading(true); setMarket(undefined); setQuote(undefined);
    void client.market(vault, account).then(value => { if (active) setMarket(value); })
      .catch(e => { if (active) setError(errorMessage(e)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; generation.current++; };
  }, [client, vault, account, refresh]);
  useEffect(() => { generation.current++; setQuote(undefined); }, [account, wrongNetwork, mode, amount, slippage]);
  const prepare = async () => {
    if (!account || wrongNetwork || lock.current) return;
    lock.current = true; setBusy(true); setError(""); setProgress(""); const current = ++generation.current;
    try {
      const next = mode === "deposit" ? await client.prepareDeposit(account, vault, amount, slippage)
        : await client.prepareRedeem(account, vault, amount, slippage, mode === "redeemInKind");
      if (current === generation.current) setQuote(next);
    } catch (e) { if (current === generation.current) setError(errorMessage(e)); }
    finally { lock.current = false; setBusy(false); }
  };
  const execute = async () => {
    if (!quote || !account || wrongNetwork || lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try {
      const active = await session();
      if (active.account.toLowerCase() !== quote.binding.account.toLowerCase()) throw new Error("Wallet changed. Review this action again.");
      await client.execute(quote, await signer(), setProgress, active.isCurrent);
      setQuote(undefined); await onConfirmed(); setRefresh(n => n + 1);
    } catch (e) { setError(errorMessage(e)); setQuote(undefined); }
    finally { lock.current = false; setBusy(false); }
  };
  const minReturn = quote?.kind === "redeem" ? vaultInterface.decodeFunctionData("redeemQuote", quote.data).minQuote as bigint : undefined;
  const nav = market?.backingUsdc !== undefined && market.supply > 0n ? market.backingUsdc * 10n ** 18n / market.supply : undefined;
  const setAction = (next: typeof mode) => { setMode(next); setAmount(next === "deposit" ? "100" : formatTokenAmount(market?.userShares ?? 0n, 18)); setError(""); setProgress(""); };
  return <div className="space-y-4">
    <button type="button" onClick={onBack} className="flex items-center gap-2 text-sm"><ArrowLeft className="h-4 w-4" />Markets</button>
    {error && <p role="alert" className="border border-red-400/20 bg-red-400/5 p-3 text-sm text-red-200">{error}</p>}
    {loading ? <p className="py-8 text-sm text-[#9BA19A]">Loading portfolio…</p> : !market ? <button className={button} onClick={() => setRefresh(n => n + 1)}>Retry</button> : <>
      <section className={panel}>
        <div className="flex flex-wrap items-start justify-between gap-4"><div><h2 className="text-2xl font-black">{market.symbol}</h2><p>{market.name}</p>
          <p className="break-all font-mono text-xs text-[#9BA19A]">{market.address}</p></div>
          <div className="text-right"><p className="text-xs text-[#9BA19A]">Backing per share</p><p className="font-mono text-xl font-bold">{usdc(nav)}</p></div></div>
        <dl className="mt-4 grid grid-cols-2 gap-px border border-white/[0.06] bg-white/[0.06] sm:grid-cols-3">
          {[['Basket spot value', usdc(market.backingUsdc)], ['Outstanding shares', shares(market.supply, market.symbol)], ['Your shares', shares(market.userShares, market.symbol)]].map(([label, value]) =>
            <div key={label} className="min-w-0 bg-[#0A0C0B] p-3"><dt className="text-xs text-[#9BA19A]">{label}</dt><dd className="mt-1 break-words font-mono text-sm font-bold">{value}</dd></div>)}
        </dl>
      </section>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className={`${panel} lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1`}>
          {market.closed ? <p className="text-sm text-[#9BA19A]">All shares were redeemed. This portfolio is closed.</p> : <>
            <div className="grid grid-cols-2 gap-2"><button type="button" disabled={busy} onClick={() => setAction("deposit")} className={`${button} ${mode === "deposit" ? "border-[#B8F78A]/60 text-[#B8F78A]" : ""}`}>Deposit</button>
              <button type="button" disabled={busy} onClick={() => setAction("redeem")} className={`${button} ${mode !== "deposit" ? "border-[#B8F78A]/60 text-[#B8F78A]" : ""}`}>Redeem</button></div>
            {mode !== "deposit" && <label className="mt-4 flex items-center gap-2 text-xs text-[#9BA19A]"><input type="checkbox" checked={mode === "redeemInKind"} disabled={busy} onChange={e => setAction(e.target.checked ? "redeemInKind" : "redeem")} />Receive basket assets instead of USDC</label>}
            <label className="mt-5 block text-xs text-[#9BA19A]">{mode === "deposit" ? "USDC amount (maximum)" : "Shares to redeem"}
              <input aria-label={mode === "deposit" ? "Deposit USDC amount" : "Shares to redeem"} value={amount} inputMode="decimal" disabled={busy} onChange={e => setAmount(e.target.value)} className={field} /></label>
            {mode !== "redeemInKind" && <label className="mt-4 block text-xs text-[#9BA19A]">Slippage (%)<input aria-label="Action slippage percent" inputMode="decimal" className={field} value={slippage} disabled={busy} onChange={e => setSlippage(e.target.value)} /></label>}
            {quote && <dl className="mt-5 space-y-3 border-t border-white/[0.08] pt-4 text-xs">
              <div className="flex justify-between gap-3"><dt className="text-[#9BA19A]">{mode === "deposit" ? "Estimated purchase" : "Estimated return"}</dt><dd className="font-mono">{mode === "redeemInKind" ? "Basket assets" : usdc(quote.estimatedUsdc)}</dd></div>
              {mode === "deposit" && <div className="flex justify-between gap-3"><dt className="text-[#9BA19A]">Maximum spend</dt><dd className="font-mono">{usdc(quote.maxUsdc)}</dd></div>}
              {minReturn !== undefined && <div className="flex justify-between gap-3"><dt className="text-[#9BA19A]">Minimum received</dt><dd className="font-mono">{usdc(minReturn)}</dd></div>}
              <div className="flex justify-between gap-3"><dt className="text-[#9BA19A]">{mode === "deposit" ? "Shares minted" : "Shares redeemed"}</dt><dd className="break-all text-right font-mono">{shares(quote.shares, market.symbol)}</dd></div>
              {quote.rows.map(row => <div key={row.token.address} className="flex justify-between gap-3"><dt className="text-[#9BA19A]">{row.token.symbol}</dt><dd className="break-all text-right font-mono">{formatTokenAmount(row.amount, row.token.decimals)}</dd></div>)}
            </dl>}
            {!account && <p className="mt-4 text-xs text-[#9BA19A]">Connect your wallet to continue.</p>}
            {wrongNetwork && <p className="mt-4 text-xs text-[#9BA19A]">Switch to the configured network to continue.</p>}
            {progress && <p role="status" className="mt-4 break-all text-xs text-[#B8F78A]">{progress}</p>}
            <div className="mt-5 flex justify-end"><button type="button" className={primary} disabled={busy || !account || wrongNetwork} onClick={() => void (quote ? execute() : prepare())}>
              {busy ? "Working…" : quote ? mode === "deposit" ? "Confirm deposit" : "Confirm redemption" : "Review quote"}</button></div>
            <p className="mt-3 text-xs leading-5 text-[#9BA19A]">{mode === "deposit" ? "Shares are minted after buying proportional backing. Unspent USDC is returned." : "Redeemed shares are burned. Execution fees and slippage affect USDC received."} Gas is additional.</p>
          </>}
        </section>
        <section className={`${panel} lg:col-start-1 lg:row-start-1`}><h3 className="font-bold">Vault backing</h3>
          <ul className="mt-3 divide-y divide-white/[0.06]">{market.holdings.map(h => <li key={h.token.address} className="flex flex-wrap justify-between gap-3 py-3 text-sm">
            <div>{h.token.name}<p className="font-mono text-xs text-[#9BA19A]">{formatTokenAmount(h.amount, h.token.decimals)} {h.token.symbol}</p></div><span className="font-mono">{usdc(h.valueUsdc)}</span></li>)}</ul>
          <p className="mt-3 text-xs leading-5 text-[#9BA19A]">Shares represent proportional ownership of this basket. Basket spot values are indicative; they are not redemption quotes.</p>
          <p className="mt-2 text-xs text-[#9BA19A]">Snapshot block {market.block.number}</p>
        </section>
      </div>
    </>}
  </div>;
}
