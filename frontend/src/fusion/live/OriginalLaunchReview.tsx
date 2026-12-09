"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button } from "@/src/ui";
import { executionEnabled } from "./deployment";
import { recordLaunchProgress, upsertActivity } from "./activity";
import type { CreateForm } from "../core";
import type { LiveBackend } from "./backend";
import { ProgressNotice } from "./components";
import { identityMetadata, metadataUri } from "./launchMetadata";
import { estimateLaunchGas, quoteLaunchBudget } from "./launchQuote";
import { creatorTargets, prepareOriginalLaunch, reprepareApprovedLaunch, verifyOriginalLaunch,
  type LaunchFunding, type OriginalLaunchReview as Review } from "./originalLaunch";
import type { Address, ExecutionResult, LiveSnapshot, Progress } from "./types";
import { errorMessage, formatTokenAmount, sameAddress } from "./units";

interface Props {
  backend: LiveBackend;
  snapshot: LiveSnapshot;
  form: CreateForm;
  assetSymbols?: Record<string, string>;
  account?: Address;
  wrongNetwork: boolean;
  onConfirmed(result: ExecutionResult): Promise<void> | void;
  onProgress?(progress: Progress, kind: "create" | "approval"): void;
  // When set, the host renders the launch button itself (e.g. in its wizard footer).
  onAction?(action: LaunchAction | undefined): void;
}
export interface LaunchAction { run(): void; disabled: boolean; busy: boolean }
type Quoted = Review & { budget: bigint; creatorShares: bigint; minCreatorShares: bigint;
  gas?: bigint; gasCost?: bigint };
// Generic planner caveats; the summary shows the quoted cost instead.
const QUIET_WARNINGS = new Set(["ADDITIONAL_PURCHASE_COST", "FRESH_SIMULATION_REQUIRED", "LARGE_RESERVE_PURCHASE", "NATIVE_LIMITS", "LOCAL_MOCK_ONLY"]);

// Mount at the original form's review step. Scope wallet-bound results to the same
// backend, original form revision and wallet identity, including network switches.
export function OriginalLaunchReview(props: Props) {
  const { backend, snapshot, account, wrongNetwork, form } = props;
  const metadata = useMemo(() => metadataUri(identityMetadata(form)), [form]);
  if (!account || wrongNetwork || !executionEnabled(backend.manifest) || snapshot.chainId !== backend.manifest.chainId
    || !snapshot.account || !sameAddress(account, snapshot.account) || !sameAddress(snapshot.factory, backend.manifest.contracts.factory))
    return <Alert tone="warning">Connect the review wallet on the configured deployment.</Alert>;
  const scope = `${snapshot.chainId}:${snapshot.factory.toLowerCase()}:${account.toLowerCase()}`;
  return <LaunchSummary key={JSON.stringify([scope, snapshot.quote.decimals, { ...form, imagePreview: metadata }])}
    {...props} account={account} metadataURI={metadata} />;
}

function LaunchSummary({ backend, snapshot, account, form, assetSymbols, onConfirmed, onProgress, onAction, metadataURI }:
  Props & { account: Address; metadataURI: string }) {
  const [review, setReview] = useState<Quoted>();
  const [progress, setProgress] = useState<Progress>();
  const [error, setError] = useState("");
  const [mined, setMined] = useState<ExecutionResult>();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const active = useRef(false);
  const currentBackend = useRef(backend);
  currentBackend.current = backend;
  const current = () => active.current && currentBackend.current === backend;
  const symbol = snapshot.quote.symbol, decimals = snapshot.quote.decimals;
  const units = (raw: bigint) => `${formatTokenAmount(raw, decimals)} ${symbol}`;

  // Dev-mode effects run twice per mount; start the quote only once per mounted summary.
  const quoting = useRef(false);
  useEffect(() => {
    active.current = true;
    if (quoting.current) return () => { active.current = false; };
    quoting.current = true;
    void (async () => {
      locked.current = true; setBusy(true);
      try {
        const targets = creatorTargets(form, BigInt(backend.manifest.maxSupply));
        const base = { mode: "withQuote" as const, metadataURI, antiSnipeEnabled: form.antiSnipe === true,
          minimumCreatorShares: formatTokenAmount(targets.minCreatorShares, 18) };
        setProgress({ stage: "validating", message: "Preparing the launch…" });
        let budget = 0n;
        let funding = { ...base, reserveBudget: "0" };
        let next: Review;
        if (backend.manifest.venue === "bankr") {
          // The immediate native allocation funds the reserve and creator shares.
          next = await prepareOriginalLaunch(backend, account, form, funding);
        } else {
          const first = await prepareOriginalLaunch(backend, account, form, { ...base, reserveBudget: formatTokenAmount(1n, decimals) });
          if (!current()) return;
          const salt = first.plan.nativePlan?.launchConfig.salt;
          if (!salt) throw new Error("Native launch preparation returned no salt.");
          setProgress({ stage: "simulating", message: "Quoting the reserve and creator share purchase…" });
          budget = await quoteLaunchBudget(backend, first.plan, targets.purchaseTarget);
          if (!current()) return;
          funding = { ...base, reserveBudget: formatTokenAmount(budget, decimals) };
          next = await prepareOriginalLaunch(backend, account, form, funding, salt);
        }
        if (!current()) return;
        setProgress({ stage: "simulating", message: "Estimating gas…" });
        const gas = await estimateLaunchGas(backend, next.plan).catch(() => undefined);
        if (!current()) return;
        setReview({ ...next, budget, creatorShares: targets.creatorShares, minCreatorShares: targets.minCreatorShares,
          gas: gas?.gas, gasCost: gas?.cost });
      } catch (e) { if (current()) setError(errorMessage(e)); }
      finally { locked.current = false; if (active.current) { setBusy(false); setProgress(undefined); } }
    })();
    return () => { active.current = false; };
  }, []); // Remounted by the parent key whenever the form, wallet or deployment changes.

  const run = async () => {
    if (locked.current || mined || !review) return;
    let action: "create" | "approval" = "create";
    const report = (p: Progress) => {
      // LiveBackend confirms the event before this component checks receipt-block state.
      recordLaunchProgress(snapshot.chainId, snapshot.factory, account, action, p);
      if (current() && (action !== "create" || p.stage !== "success")) {
        setProgress(p); onProgress?.(p, action);
      }
    };
    locked.current = true; setBusy(true); setError("");
    try {
      report({ stage: "validating", message: "Checking launch configuration…" });
      let next: Review = review;
      if (!current()) return;
      if (next.plan.simulation === "needs-approval") {
        action = "approval";
        next = await reprepareApprovedLaunch(backend, next, report);
      }
      if (!current()) return;
      if (next.plan.blockers.length || next.plan.simulation !== "passed")
        throw new Error(next.plan.blockers.map(blocker => blocker.message).join(", ") || "Launch simulation failed.");
      action = "create";
      const result = await backend.executeLaunch(next.plan, report);
      if (current()) setMined(result);
      await verifyOriginalLaunch(backend, next.plan, result);
      upsertActivity(snapshot.chainId, snapshot.factory, account, { hash: result.hash, kind: "create", status: "confirmed",
        at: Date.now(), block: result.blockNumber }, result.replacedHash);
      if (current()) {
        onProgress?.({ stage: "success", hash: result.hash, transactionStatus: "confirmed" }, "create");
        await onConfirmed(result);
      }
    } catch (e) { if (current()) setError(errorMessage(e)); }
    finally { locked.current = false; if (active.current) { setBusy(false); setProgress(undefined); } }
  };

  const runRef = useRef(run);
  runRef.current = run;
  const disabled = busy || !!mined || !review || review.plan.blockers.length > 0;
  useEffect(() => {
    onAction?.({ run: () => void runRef.current(), disabled, busy });
  }, [onAction, disabled, busy]);
  useEffect(() => () => onAction?.(undefined), [onAction]);

  const plan = review?.plan;
  const needsApproval = plan?.approvals.some(a => a.allowance < a.amount);
  const shares = (raw: bigint) => `${formatTokenAmount(raw, 18)} ${form.symbol.trim().toUpperCase() || "shares"}`;
  const configuration: Array<[string, string]> = [
    ["Launch venue", backend.manifest.venue === "bankr" ? "Bankr" : "Clanker"], ["Name", form.name], ["Symbol", form.symbol.trim().toUpperCase()], ["Metadata", metadataURI],
    ["Initial outstanding shares", form.seed], ["Initial backing per share", `${form.nav} ${symbol}`],
    ["Creator allocation", review ? `${shares(review.creatorShares)} (at least ${shares(review.minCreatorShares)})` : form.creatorShares || "—"],
    ["Buy fee", `${form.buyTax}%`], ["Sell fee", `${form.sellTax}%`],
    ["Holder allocation", `${form.dividends}%`],
    ...(backend.manifest.venue === "clanker" ? [["Dividend threshold", `${form.minHold}%`] as [string, string]] : []),
    ["Accumulation", `${form.acc}%`], ["Retirement", `${form.ret}%`],
    ["Strategy threshold", `${form.minStrategy} ${symbol}`],
    ...(backend.manifest.venue === "clanker" ? [["Opening anti-snipe", form.antiSnipe ? "Enabled" : "Disabled"] as [string, string]] : []), ["Slippage", `${form.slippage}%`],
  ];
  const row = (label: string, value: string, strong?: boolean) => <div key={label} className="flex justify-between gap-4 py-2">
    <dt className={strong ? "font-semibold" : undefined}>{label}</dt>
    <dd className={strong ? "break-all text-right font-black" : "break-all text-right"}>{value}</dd></div>;
  return <div className="space-y-4">
    <dl className="divide-y divide-white/10 text-sm">
      {configuration.map(([label, value]) => row(label, value))}
      {form.picks.map(pick => row(assetSymbols?.[pick.asset.toLowerCase()] || pick.asset, `${pick.weight}%`))}
    </dl>
    {review && plan && <dl className="divide-y divide-white/10 border-t border-white/10 pt-2 text-sm">
      {row("Basket backing", `${units(review.backingBudget)} (up to ${units(review.basketCap)})`)}
      {row(backend.manifest.venue === "bankr" ? "Additional native purchase" : "Reserve and creator share purchase", units(review.budget))}
      {review.draft.maxQuote !== undefined && row(`Total ${symbol} cost (maximum)`, units(review.draft.maxQuote), true)}
      {plan.transaction.value > 0n && row("Native launch fee", `${formatTokenAmount(plan.transaction.value, 18)} ETH`)}
      {row("Estimated gas", review.gas === undefined ? "Unavailable at this block"
        : `${review.gas.toLocaleString()} units${review.gasCost === undefined ? "" : ` · ~${Number(formatTokenAmount(review.gasCost, 18)).toPrecision(3)} ETH`}`)}
    </dl>}
    {review && needsApproval && <p className="text-xs text-[#9BA19A]">Launching first asks you to approve {symbol}; that approval's gas is separate.</p>}
    {plan?.warnings.filter(w => !QUIET_WARNINGS.has(w.code)).map((w, i) => <Alert key={i} tone="warning">{w.message}</Alert>)}
    {plan?.blockers.map((b, i) => <Alert key={i} tone="danger">{b.message}</Alert>)}
    <ProgressNotice progress={progress} />
    {mined && <p className="break-all text-sm">Launch receipt {mined.hash} · block {mined.blockNumber}</p>}
    {error && <Alert tone="danger">{error}</Alert>}
    {!onAction && <div className="flex justify-end pt-4">
      <Button disabled={disabled} onClick={() => void run()}>Launch portfolio</Button>
    </div>}
  </div>;
}
