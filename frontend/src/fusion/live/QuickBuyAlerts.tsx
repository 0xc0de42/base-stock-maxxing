"use client";

import type { IndexClient } from "../index/client";
import type { IndexDeployment } from "../index/types";
import { runIndexQuickBuy } from "../index/quickBuy";
import { Contract, type JsonRpcProvider } from "ethers";
import { useEffect, useRef, useState } from "react";
import type { QuickBuyIntent, QuickBuyPort } from "../ports";
import { ERC20_ABI } from "./abi";
import { activityKey, readActivity, upsertActivity } from "./activity";
import { LiveBackend } from "./backend";
import { runQuickBuy, type QuickBuyProgress } from "./quickBuy";
import { requireExecution } from "./deployment";
import { venueAdapter } from "./selectedVenue";
import type { Address, DeploymentManifest, TransactionStatus } from "./types";
import { errorMessage, formatTokenAmount, parseTokenAmount, requireRaw, sameAddress } from "./units";
import { QuickBuyWalletChanged, type WalletPort } from "./wallet";

interface SubmittedTransaction {
  id: string;
  label: string;
  spend: string;
  account: Address;
  hash: string;
  replacedHash?: string;
  status: TransactionStatus | "submitted" | "unknown" | "unverified";
}

const statusText: Record<SubmittedTransaction["status"], string> = {
  submitted: "Submitted · Awaiting receipt", confirmed: "Confirmed", reverted: "Reverted",
  replaced: "Replaced with a different transaction", cancelled: "Cancelled", unknown: "Receipt unavailable",
  unverified: "Mined · Token delivery unverified",
};

export function useListQuickBuy(manifest: DeploymentManifest | IndexDeployment, provider: JsonRpcProvider | undefined, wallet: WalletPort, localWalletRpc?: string, deployments: DeploymentManifest[] = ("venue" in manifest ? [manifest] : []), indexClient?: IndexClient) {
  const currentIndex = useRef(indexClient);
  currentIndex.current = indexClient;
  const currentManifest = useRef(manifest);
  currentManifest.current = manifest;
  const locked = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<QuickBuyPort["feedback"]>();
  const [confirmations, setConfirmations] = useState(0);
  const [lastFill, setLastFill] = useState<QuickBuyPort["lastFill"]>();
  const [alerts, setAlerts] = useState<SubmittedTransaction[]>([]);
  const dismissed = useRef(new Set<string>());
  const dismiss = (id: string) => {
    dismissed.current.add(id);
    setAlerts(rows => rows.filter(row => row.id !== id));
  };

  const buy = async ({ token, factory, symbol, amount, slippage }: QuickBuyIntent) => {
    if (locked.current || !provider) return;
    locked.current = true;
    setBusy(true);
    let account = wallet.account;
    let currentWallet: (() => boolean) | undefined;
    let pending: SubmittedTransaction | undefined;
    const show = (message: string, error = false) => setFeedback({ token, account, message, error });
    try {
      const index = indexClient && factory && sameAddress(factory, indexClient.manifest.contracts.factory) ? indexClient : undefined;
      const owner = index?.manifest ?? (factory ? deployments.find(d => d.chainId === manifest.chainId && sameAddress(d.contracts.factory, factory)) : manifest);
      if (!owner) throw new Error("The portfolio’s owning deployment is unavailable.");
      if (!index) requireExecution(owner as DeploymentManifest);
      const amountIn = requireRaw(parseTokenAmount(amount, 6), "USDC amount");
      const slippageBps = Number(parseTokenAmount(slippage, 2));
      if (slippageBps > 2000) throw new Error("Slippage must be 20% or less.");
      show(wallet.connected ? "Checking wallet and network…" : "Connect your wallet to continue this buy…");
      const binding = await wallet.prepareQuickBuy();
      account = binding.account;
      currentWallet = binding.isCurrent;
      const isCurrent = () => active.current && binding.isCurrent() && currentManifest.current === manifest && currentIndex.current === indexClient;
      const previous = readActivity(activityKey(owner.chainId, owner.contracts.factory, account))
        .filter(row => row.status === "pending" && typeof row.marketToken === "string" && sameAddress(row.marketToken, token));
      for (const row of previous) {
        const receipt = await provider.getTransactionReceipt(row.hash);
        if (receipt?.status !== 0 && receipt?.status !== 1)
          throw new Error("Previous Quick Buy transaction is awaiting confirmation: " + row.hash);
      }
      const backend = index ? undefined : new LiveBackend(owner as DeploymentManifest, provider, async () => {
        if (!isCurrent()) throw new Error("Wallet account or network changed. Select Buy again.");
        return wallet.signer();
      }, venueAdapter((owner as DeploymentManifest).venue), deployments);
      const report = (p: QuickBuyProgress) => {
        const approval = p.kind === "approval", settlement = p.kind === "settlement";
        if (p.hash) {
          const id = p.replacedHash?.toLowerCase() ?? p.hash.toLowerCase();
          const previous = pending?.id === id || pending?.hash.toLowerCase() === p.hash.toLowerCase() ? pending : undefined;
          const alert: SubmittedTransaction = { id: previous?.id ?? id, label: settlement ? `Collect portfolio fees for ${symbol}` : approval ? `USDC approval for ${symbol}` : `Quick Buy ${symbol}`,
            spend: settlement ? "Network gas only · no USDC spend" : amount + " USDC", account: binding.account, hash: p.hash, replacedHash: p.replacedHash ?? previous?.replacedHash,
            status: p.transactionStatus ?? (p.stage === "failed" ? "unverified" : previous?.status ?? "submitted") };
          pending = alert;
          upsertActivity(owner.chainId, owner.contracts.factory, binding.account, {
            marketToken: token, hash: p.hash, kind: settlement ? "claimRevenue" : approval ? "approval" : "quickBuy", status: p.transactionStatus ?? "pending", at: Date.now(),
          }, p.replacedHash);
          if (!dismissed.current.has(alert.id)) setAlerts(rows => [alert, ...rows.filter(row => row.id !== alert.id)]);
        }
        if (isCurrent()) {
          const detail = p.message ?? (settlement && p.stage === "confirming" ? "Waiting for portfolio fee collection…" : undefined) ?? ({
            validating: "Verifying wallet and network…", approving: "Confirm the USDC approval in your wallet.",
            approval_confirming: "Waiting for the USDC approval receipt…", writing: "Confirm the purchase in your wallet.",
            confirming: "Waiting for the purchase receipt…", simulating: "Checking the purchase…",
          } as Partial<Record<QuickBuyProgress["stage"], string>>)[p.stage];
          if (detail && p.minOut !== undefined && p.decimals !== undefined)
            show(`${detail} Minimum received: ${formatTokenAmount(p.minOut, p.decimals)} ${symbol}. Route: ${p.route}.`);
          else if (detail) show(detail);
        }
      };
      const result = index
        ? await runIndexQuickBuy(index, { account, token, amount, slippage }, wallet.signer, report, isCurrent)
        : await runQuickBuy(backend!, { account, token, amountIn, slippageBps }, report, isCurrent);
      if (result.issuance) setAlerts(rows => rows.map(row => row.hash.toLowerCase() === result.hash.toLowerCase()
        ? { ...row, spend: `${formatTokenAmount(result.spent, 6)} USDC spent · ${formatTokenAmount(result.refund, 6)} USDC refunded` } : row));
      setLastFill({ token, block: result.blockNumber });
      setConfirmations(n => n + 1);
      if (!isCurrent()) return;
      const receipt = `${result.issuance ? "Issued" : "Bought"} ${formatTokenAmount(result.received, result.decimals)} ${symbol} · ${formatTokenAmount(result.spent, 6)} USDC spent${result.refund ? ` · ${formatTokenAmount(result.refund, 6)} USDC refunded` : ""} · Confirmed in block ${result.blockNumber}`;
      show(receipt);
      const balances = await Promise.allSettled([owner.settlementToken, token].map(address =>
        new Contract(address, ERC20_ABI, provider).balanceOf(binding.account, { blockTag: result.blockNumber }) as Promise<bigint>));
      const amounts = balances.map((balance, i) => balance.status === "fulfilled"
        ? formatTokenAmount(balance.value, i ? result.decimals : 6) + " " + (i ? symbol : "USDC") : undefined);
      if (isCurrent() && amounts.some(Boolean)) show(receipt + " · Balance: " + amounts.filter(Boolean).join(" / "));
    } catch (error) {
      if (pending?.status === "submitted") {
        const id = pending.id;
        setAlerts(rows => rows.map(row => row.id === id ? { ...row, status: "unknown" } : row));
      }
      if (error instanceof QuickBuyWalletChanged || (currentWallet && !currentWallet())) {
        const message = "Quick Buy stopped after your wallet account or network changed.";
        setFeedback({ token, error: true, message: pending ? message + " Check submitted transactions in Transaction alerts." : message });
      } else {
        const message = errorMessage(error);
        show(localWalletRpc && message.startsWith("Wallet RPC is temporarily unavailable.")
          ? `${message} Check that chain ${manifest.chainId} in your wallet uses ${localWalletRpc}.`
          : message, true);
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return { quickBuy: { buy, busy, feedback, confirmations, lastFill } satisfies QuickBuyPort, alerts, dismiss };
}

function HashField({ hash }: { hash: string }) {
  const field = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  return <div className="mt-2 flex items-start gap-2">
    <code ref={field} aria-label="Transaction hash" className="min-w-0 flex-1 select-all break-all font-mono text-xs text-neutral-300">{hash}</code>
    <button type="button" aria-label="Copy transaction hash" className="text-xs underline" onClick={async () => {
      try { await navigator.clipboard.writeText(hash); setCopied(true); }
      catch {
        const selection = window.getSelection();
        if (selection && field.current) {
          const range = document.createRange();
          range.selectNodeContents(field.current);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
    }}>{copied ? "Copied" : "Copy"}</button>
  </div>;
}

export function QuickBuyAlerts({ alerts, dismiss }: { alerts: SubmittedTransaction[]; dismiss(id: string): void }) {
  if (!alerts.length) return null;
  return <section aria-label="Transaction alerts" aria-live="polite"
    className="fixed bottom-20 right-3 z-[100] max-h-[42dvh] w-[min(23rem,calc(100vw-1.5rem))] space-y-2 overflow-y-auto sm:right-5">
    {alerts.map(alert => <article key={alert.id} aria-label={alert.label}
      className="rounded-lg border border-white/25 bg-neutral-900 p-3 text-sm text-white shadow-lg">
      <div className="flex justify-between gap-3">
        <strong>{alert.label}</strong>
        <button type="button" aria-label="Dismiss transaction alert" onClick={() => dismiss(alert.id)}>×</button>
      </div>
      <p>{alert.spend} · {statusText[alert.status]}</p>
      <p title={alert.account} className="text-xs text-neutral-400">Wallet {alert.account.slice(0, 6)}…{alert.account.slice(-4)}</p>
      <HashField key={alert.hash} hash={alert.hash}/>
      {alert.replacedHash && <p className="mt-1 break-all text-xs text-neutral-400">Original hash {alert.replacedHash}</p>}
    </article>)}
  </section>;
}
