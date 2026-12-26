"use client";

import type { IndexClient } from "../index/client";
import { indexClientForFactory } from "../index/deployments";
import type { IndexQuote, IndexDeployment } from "../index/types";
import { runIndexQuickBuy } from "../index/quickBuy";
import { Contract, type JsonRpcProvider } from "ethers";
import { useEffect, useRef, useState } from "react";
import type { QuickBuyIntent, QuickBuyPort } from "../ports";
import { formatUnits } from "../core";
import { amountText } from "../ui/Amount";
import { ERC20_ABI } from "./abi";
import { activityKey, quickBuyScope, recoveredActivity, subscribeActivity, upsertActivity } from "./activity";
import { startTransactionAction } from "./transactionAction";
import type { QuickBuyProgress } from "./types";
import type { Address, TransactionStatus } from "./types";
import { checkQuickBuyTerms } from "./quickBuyTerms";
import { errorMessage, formatTokenAmount, sameAddress } from "./units";
import type { WalletPort } from "./wallet";

export interface SubmittedTransaction {
  id: string;
  label: string;
  spend: string;
  spendExact?: string;
  account: Address;
  hash: string;
  replacedHash?: string;
  status: TransactionStatus | "submitted" | "unknown" | "unverified";
}

export function useListQuickBuy({
  manifest,
  provider,
  wallet,
  localWalletRpc,
  indexClient,
  previous = [],
}: {
  manifest: IndexDeployment;
  provider: JsonRpcProvider | undefined;
  wallet: WalletPort;
  localWalletRpc?: string;
  indexClient?: IndexClient;
  previous?: (IndexClient | undefined)[];
}) {
  const clientFor = (factory?: Address) => indexClientForFactory(factory, indexClient, ...previous);
  const supports = (factory?: Address) => clientFor(factory)?.manifest.chainId === manifest.chainId;
  const [review, setReview] = useState<QuickBuyPort["review"]>();
  const cancelReview = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancelReview.current?.(), [manifest, indexClient, wallet.account, wallet.chainId]);
  const currentIndex = useRef(indexClient);
  currentIndex.current = indexClient;
  const currentManifest = useRef(manifest);
  currentManifest.current = manifest;
  const locked = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<QuickBuyPort["feedback"]>();
  const [confirmations, setConfirmations] = useState(0);
  const [lastFill, setLastFill] = useState<QuickBuyPort["lastFill"]>();
  const [alerts, setAlerts] = useState<SubmittedTransaction[]>([]);
  const activityBindings = useRef(
    new Map<
      string,
      {
        key: ReturnType<typeof activityKey>;
        token: Address;
        manifest: IndexDeployment;
        indexClient: IndexClient | undefined;
      }
    >(),
  );
  const recovered = useRef(new Set<string>());
  const [activityRevision, setActivityRevision] = useState(0);
  useEffect(
    () =>
      subscribeActivity((key) => {
        if ([...activityBindings.current.values()].some((binding) => binding.key === key))
          setActivityRevision((n) => n + 1);
      }),
    [],
  );
  useEffect(() => {
    // The send promise may have ended during a receipt outage. Its original
    // journal continues read-only recovery and is the authority for this alert.
    const updates = alerts.flatMap((alert) => {
      if (alert.status !== "unknown") return [];
      const binding = activityBindings.current.get(alert.id);
      if (!binding) return [];
      const saved = recoveredActivity(binding.key, alert.hash);
      if (saved.kind === "none") return [];
      const transaction = saved.value;
      const key = `${alert.id}:${transaction.hash}:${transaction.status}`;
      if (recovered.current.has(key)) return [];
      recovered.current.add(key);
      return [{ alert, binding, transaction }];
    });
    if (!updates.length) return;
    setAlerts((rows) =>
      rows.map((row) => {
        const update = updates.find((item) => item.alert.id === row.id && item.alert.hash === row.hash);
        return update && row.status === "unknown"
          ? {
              ...row,
              hash: update.transaction.hash,
              replacedHash: update.transaction.replacedHash ?? row.replacedHash,
              status: update.transaction.status,
            }
          : row;
      }),
    );
    const fills = updates.filter(
      ({ alert, binding, transaction }) =>
        transaction.status === "confirmed" &&
        (transaction.kind === "quickBuy" || transaction.kind === "depositQuote") &&
        wallet.account &&
        sameAddress(wallet.account, alert.account) &&
        wallet.chainId === binding.manifest.chainId &&
        binding.manifest === currentManifest.current &&
        binding.indexClient === currentIndex.current,
    );
    const latest = fills.sort((a, b) => b.transaction.block - a.transaction.block)[0];
    if (latest) {
      setLastFill({ token: latest.binding.token, block: latest.transaction.block });
      setConfirmations((n) => n + fills.length);
      setFeedback((current) =>
        current?.error &&
        current.account &&
        sameAddress(current.account, latest.alert.account) &&
        sameAddress(current.token, latest.binding.token)
          ? { ...current, error: false, message: "Purchase confirmed" }
          : current,
      );
    }
  }, [alerts, activityRevision, wallet.account, wallet.chainId]);
  const dismissed = useRef(new Set<string>());
  const dismiss = (id: string) => {
    dismissed.current.add(id);
    activityBindings.current.delete(id);
    setAlerts((rows) => rows.filter((row) => row.id !== id));
  };

  const runQuickBuy = async (intent: QuickBuyIntent) => {
    const { token, factory, symbol, amount, slippage } = intent;
    if (locked.current || !provider) return;
    locked.current = true;
    setBusy(true);
    let account = wallet.account;
    let currentWallet: (() => boolean) | undefined;
    let pending: SubmittedTransaction | undefined;
    const show = (message: string, error = false) => setFeedback({ token, account, message, error });
    const showWalletChanged = () => {
      const message = "Quick Buy stopped after your wallet account or network changed.";
      setFeedback({
        token,
        error: true,
        message: pending ? message + " Check submitted transactions in Transaction alerts." : message,
      });
    };
    const showFailure = (message: string) =>
      show(
        localWalletRpc && message.startsWith("Wallet RPC is temporarily unavailable.")
          ? `${message} Check that chain ${manifest.chainId} in your wallet uses ${localWalletRpc}.`
          : message,
        true,
      );
    try {
      const index = clientFor(factory);
      if (!index || !supports(factory)) return showFailure("The portfolio’s owning deployment is unavailable.");
      const terms = checkQuickBuyTerms(intent);
      if (terms.kind === "error") return show(terms.error.message, true);
      show(wallet.connected ? "Checking wallet and network…" : "Connect your wallet to continue this buy…");
      const session = await wallet.prepareQuickBuy();
      if (session.kind === "error")
        return session.error.code === "WALLET_CHANGED" ? showWalletChanged() : showFailure(session.error.message);
      const binding = session.value;
      account = binding.account;
      currentWallet = binding.isCurrent;
      const opened = await quickBuyScope(index, binding.account, token);
      if (opened.kind === "error") return binding.isCurrent() ? showFailure(opened.error.message) : showWalletChanged();
      const scope = opened.value;
      const isCurrent = (execution?: string) =>
        active.current &&
        binding.isCurrent() &&
        currentManifest.current === manifest &&
        currentIndex.current === indexClient &&
        (execution === undefined || execution === scope);
      const report = (p: QuickBuyProgress) => {
        const approval = p.kind === "approval",
          settlement = p.kind === "settlement";
        if (p.hash) {
          const id = scope + (p.replacedHash?.toLowerCase() ?? p.hash.toLowerCase());
          const previous =
            pending?.id === id || pending?.hash.toLowerCase() === p.hash.toLowerCase() ? pending : undefined;
          const alert: SubmittedTransaction = {
            id: previous?.id ?? id,
            label: settlement
              ? `Collect portfolio fees for ${symbol}`
              : approval
                ? `USDC approval for ${symbol}`
                : `Quick Buy ${symbol}`,
            spend: settlement ? "Network gas only · no USDC spend" : amount + " USDC",
            account: binding.account,
            hash: p.hash,
            replacedHash: p.replacedHash ?? previous?.replacedHash,
            status: p.transactionStatus ?? (p.stage === "failed" ? "unverified" : (previous?.status ?? "submitted")),
          };
          pending = alert;
          activityBindings.current.set(alert.id, { key: activityKey(scope), token, manifest, indexClient });
          upsertActivity(
            activityKey(scope),
            {
              marketToken: token,
              hash: p.hash,
              kind: settlement ? "claimRevenue" : approval ? "approval" : "quickBuy",
              status: p.transactionStatus ?? "pending",
              at: Date.now(),
            },
            p.replacedHash,
          );
          if (!dismissed.current.has(alert.id))
            setAlerts((rows) => [alert, ...rows.filter((row) => row.id !== alert.id)]);
        }
        if (isCurrent()) {
          const detail =
            p.message ??
            (settlement && p.stage === "confirming" ? "Waiting for portfolio fee collection…" : undefined) ??
            (
              {
                validating: "Verifying wallet and network…",
                approving: "Confirm the USDC approval in your wallet.",
                approval_confirming: "Waiting for the USDC approval receipt…",
                writing: "Confirm the purchase in your wallet.",
                confirming: "Waiting for the purchase receipt…",
                simulating: "Checking the purchase…",
              } as Partial<Record<QuickBuyProgress["stage"], string>>
            )[p.stage];
          if (detail && p.minOut !== undefined && p.decimals !== undefined)
            show(
              `${detail} Minimum received: ${formatTokenAmount(p.minOut, p.decimals)} ${symbol}. Route: ${p.route}.`,
            );
          else if (detail) show(detail);
        }
      };
      const requestReview = (quote: IndexQuote) =>
        new Promise<"confirm" | "cancel">((resolve) => {
          const finish = (decision: "confirm" | "cancel") => {
            if (cancelReview.current !== cancel) return;
            cancelReview.current = undefined;
            setReview(undefined);
            resolve(decision);
          };
          const cancel = () => finish("cancel");
          cancelReview.current = cancel;
          setReview({ intent, quote, confirm: () => finish("confirm"), cancel });
        });
      const outcome = await runIndexQuickBuy({
        client: index,
        input: { account, token, amount, slippage },
        signer: wallet.signer,
        report,
        isCurrent,
        review: requestReview,
      });
      if (outcome.kind === "error") {
        if (typeof outcome.error !== "string")
          return binding.isCurrent() ? showFailure(outcome.error.message) : showWalletChanged();
        if (!isCurrent()) return showWalletChanged();
        const messages = {
          CANCELLED: "Quick Buy cancelled before signing.",
          INVALID_TERMS: "Incomplete or mismatched deposit terms. Request a fresh review.",
          REVIEW_REQUIRED: "Open the portfolio to review its fees.",
        };
        show(messages[outcome.error], outcome.error !== "CANCELLED");
        return;
      }
      const result = outcome.value;
      const alertId = pending?.id;
      const usdc = (raw: bigint) => amountText({ raw, token: { symbol: "USDC", decimals: 6 } });
      if (result.issuance)
        setAlerts((rows) =>
          rows.map((row) =>
            row.id === alertId
              ? {
                  ...row,
                  spend: `${usdc(result.spent)} spent · ${usdc(result.refund)} refunded`,
                  spendExact: `${formatUnits(result.spent, 6)} USDC spent · ${formatUnits(result.refund, 6)} USDC refunded`,
                }
              : row,
          ),
        );
      setLastFill({ token, block: result.blockNumber });
      setConfirmations((n) => n + 1);
      if (!isCurrent()) return;
      const receipt = `${result.issuance ? "Issued" : "Bought"} ${amountText({ raw: result.received, token: { symbol, decimals: result.decimals } })} · ${usdc(result.spent)} spent${result.refund ? ` · ${usdc(result.refund)} refunded` : ""} · Confirmed in block ${result.blockNumber}`;
      show(receipt);
      const balances = await Promise.allSettled(
        [index.manifest.settlementToken, token].map(
          (address) =>
            new Contract(address, ERC20_ABI, provider).balanceOf(binding.account, {
              blockTag: result.blockNumber,
            }) as Promise<bigint>,
        ),
      );
      const amounts = balances.map((balance, i) =>
        balance.status === "fulfilled"
          ? i
            ? amountText({ raw: balance.value, token: { symbol, decimals: result.decimals } })
            : usdc(balance.value)
          : undefined,
      );
      if (isCurrent() && amounts.some(Boolean)) show(receipt + " · Balance: " + amounts.filter(Boolean).join(" / "));
    } catch (error) {
      if (pending?.status === "submitted") {
        const id = pending.id;
        setAlerts((rows) => rows.map((row) => (row.id === id ? { ...row, status: "unknown" } : row)));
      }
      if (currentWallet && !currentWallet()) showWalletChanged();
      else showFailure(errorMessage(error));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const buy = (intent: QuickBuyIntent) => startTransactionAction("quick-buy", () => runQuickBuy(intent));
  return {
    quickBuy: { buy, supports, review, busy, feedback, confirmations, lastFill } satisfies QuickBuyPort,
    alerts,
    dismiss,
  };
}
