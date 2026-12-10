"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Signer } from "ethers";
import { Alert } from "@/src/ui";
import type { CreateForm } from "../core";
import type { Address } from "../live/types";
import type { LaunchAction } from "../live/OriginalLaunchReview";
import { errorMessage, formatTokenAmount, hashValue, sameAddress } from "../live/units";
import { WalletForkError, type IndexClient } from "./client";
import type { IndexQuote } from "./types";
import { indexInputFromOriginalForm } from "./originalIndexLaunch";

import { resolveIndexIdentity } from "./identity";

interface Props {
  client: IndexClient; form: CreateForm; total: string; account?: Address; wrongNetwork: boolean;
  localWalletRpc?: string;
  addLocalNetwork?(): Promise<void>;
  signer(): Promise<Signer>; session(): Promise<{ account: Address; isCurrent(): boolean }>;
  onAction(action: LaunchAction | undefined): void; onConfirmed(vault: Address): Promise<void> | void;
}
export function OriginalIndexLaunchReview(props: Props) {
  const key = hashValue({ form: props.form, total: props.total, account: props.account, chain: props.client.manifest.chainId,
    factory: props.client.manifest.contracts.factory, wrongNetwork: props.wrongNetwork });
  return <Review key={key} {...props} />;
}
function Review({ client, form, total, account, wrongNetwork, signer, session, onAction, onConfirmed, addLocalNetwork, localWalletRpc }: Props) {
  const [quote, setQuote] = useState<IndexQuote>(), [error, setError] = useState("");
  const [forkError, setForkError] = useState<WalletForkError>();
  const [busy, setBusy] = useState(false), [progress, setProgress] = useState(""), [retry, setRetry] = useState(0);
  const alive = useRef(false), locked = useRef(false);
  const input = useMemo(() => indexInputFromOriginalForm(form, total), [form, total]);
  useEffect(() => {
    alive.current = true;
    let active = true;
    const controller = new AbortController();
    if (!account || wrongNetwork) { setError("Connect your wallet on the configured network to review this launch."); return () => { alive.current = false; }; }
    if (form.image && !/^(https:\/\/|ipfs:\/\/)/.test(form.image)) {
      setError("Use an HTTPS or IPFS image URL in Identity."); return () => { alive.current = false; };
    }
    setBusy(true); setError(""); setForkError(undefined); setQuote(undefined); setProgress("Quoting basket purchases…");
    void resolveIndexIdentity(input, client.manifest.chainId, controller.signal).then(resolved => {
      if (!active) throw new Error("Launch review changed.");
      return client.prepareCreate(account, resolved);
    }).then(q => { if (active) setQuote(q); }).catch(e => { if (active) setError(errorMessage(e)); })
      .finally(() => { if (active) { setBusy(false); setProgress(""); } });
    return () => { active = false; alive.current = false; controller.abort(); };
  }, [client, account, wrongNetwork, input, retry, form.image]);
  const run = async () => {
    if (!quote || locked.current || !account) return;
    locked.current = true; setBusy(true); setError(""); setForkError(undefined);
    try {
      const current = await session();
      if (!sameAddress(current.account, account)) throw new Error("Wallet changed. Refresh the launch quote.");
      await client.execute(quote, await signer(), message => { if (alive.current) setProgress(message); }, current.isCurrent);
      if (alive.current) await onConfirmed(quote.predictedVault!);
    } catch (e) { if (alive.current) { setError(errorMessage(e)); setForkError(e instanceof WalletForkError ? e : undefined); setQuote(undefined); } }
    finally { locked.current = false; if (alive.current) { setBusy(false); setProgress(""); } }
  };
  const runRef = useRef(run); runRef.current = run;
  const disabled = busy || !quote || !account || wrongNetwork;
  useEffect(() => { onAction({ run: () => void runRef.current(), disabled, busy }); }, [onAction, disabled, busy]);
  useEffect(() => () => onAction(undefined), [onAction]);
  const money = (v: bigint) => `${formatTokenAmount(v, 6)} USDC`;
  const rows: Array<[string, string]> = [["Name", form.name], ["Symbol", form.symbol.toUpperCase()],
    ["Maximum USDC spend", `${total} USDC`], ["Initial ownership", "100% to your wallet"], ["Slippage", `${form.slippage}%`], ["Network gas", "Additional ETH · shown by your wallet"]];
  if (quote) rows.push(["Estimated basket purchase", money(quote.estimatedUsdc)],
    ["Estimated shares to your wallet", `${formatTokenAmount(quote.shares, 18)} ${form.symbol.toUpperCase()}`]);
  return <div className="space-y-3">
    <dl className="divide-y divide-white/[0.06] text-sm">{rows.map(([label, value]) => <div key={label} className="flex justify-between gap-4 py-2"><dt className="text-[#9BA19A]">{label}</dt><dd className="max-w-[65%] break-words text-right font-mono">{value}</dd></div>)}</dl>
    {quote && <ul className="divide-y divide-white/[0.06] text-sm">{quote.rows.map(row => <li key={row.token.address} className="flex justify-between gap-3 py-2"><span>{row.token.symbol}</span><span className="break-all text-right font-mono text-xs text-[#9BA19A]">{formatTokenAmount(row.amount, row.token.decimals)}</span></li>)}</ul>}
    <p className="text-xs leading-5 text-[#7C827C]">Your deposit buys the basket and mints your shares. Unspent USDC is returned. Gas is additional. Later deposits mint proportional shares; redemptions burn them.</p>
    {progress && <p role="status" className="break-all text-sm text-[#9BA19A]">{progress}</p>}
    {error && <Alert tone="danger">{error}</Alert>}
    {forkError && <details className="break-all text-xs text-[#9BA19A]"><summary>Connection details</summary>
      <p>Chain {client.manifest.chainId}, block {forkError.blockNumber}</p>
      <p>App hash: {forkError.appHash}</p><p>Wallet hash: {forkError.walletHash ?? "Unavailable"}</p>
    </details>}
    {forkError && addLocalNetwork && !busy && <button type="button" className="text-xs underline" onClick={async () => {
      setBusy(true);
      try { await addLocalNetwork(); }
      catch (e) { setError(errorMessage(e)); }
      finally { if (alive.current) setBusy(false); }
    }}>Set up app’s local network</button>}
    {forkError && client.manifest.chainId === 31337 && <p className="text-xs text-[#9BA19A]">If your wallet already has chain 31337, edit its RPC URL to match the app’s local network{localWalletRpc ? ` (${localWalletRpc})` : ""}. Then refresh the launch quote.</p>}
    {!busy && account && !wrongNetwork && <button type="button" onClick={() => setRetry(n => n + 1)} className="text-xs text-[#9BA19A] underline">Refresh launch quote</button>}
  </div>;
}
