"use client";
import { useEffect, useRef, useState } from "react";
import { Alert, Button } from "@/src/ui";
import { recordLaunchProgress, upsertActivity } from "./activity";
import type { CreateForm } from "../core";
import type { LiveBackend } from "./backend";
import { Field, Panel, ProgressNotice, Select } from "./components";
import { prepareOriginalLaunch, reprepareApprovedLaunch, verifyOriginalLaunch, type LaunchFunding, type OriginalLaunchReview as Review } from "./originalLaunch";
import type { Address, ExecutionResult, LiveSnapshot, Progress } from "./types";
import { errorMessage, formatTokenAmount, parseTokenAmount, sameAddress } from "./units";

interface Props {
  backend: LiveBackend;
  snapshot: LiveSnapshot;
  form: CreateForm;
  account?: Address;
  wrongNetwork: boolean;
  onConfirmed(result: ExecutionResult): Promise<void> | void;
  onProgress?(progress: Progress, kind: "create" | "approval"): void;
}
type Reviewed = Review & { gas?: bigint; gasCost?: bigint };
async function estimate(backend: LiveBackend, review: Review): Promise<Reviewed> {
  const { plan } = review;
  if (plan.simulation !== "passed") return review;
  const [gas, fees] = await Promise.all([backend.provider.estimateGas({ ...plan.transaction, from: plan.binding.account }),
    backend.provider.getFeeData()]);
  const unitFee = fees.maxFeePerGas ?? fees.gasPrice;
  return { ...review, gas, gasCost: unitFee === null ? undefined : gas * unitFee };
}

const emptyFunding: LaunchFunding = { mode: "inKind", reserveBudget: "", minimumCreatorShares: "", metadataURI: "", antiSnipeEnabled: false };

function draftAmount(value: unknown, decimals: number, below?: string): string {
  if (typeof value !== "string" || value.length > 128) return "";
  try {
    const raw = parseTokenAmount(value, decimals);
    return raw > 0n && (below === undefined || raw < parseTokenAmount(below, decimals)) ? value.trim() : "";
  } catch { return ""; }
}

function validatedFunding(value: unknown, decimals: number, seed: string): LaunchFunding {
  if (!value || typeof value !== "object") return emptyFunding;
  const draft = value as Partial<Record<keyof LaunchFunding, unknown>>;
  const uri = draft.metadataURI;
  return {
    mode: draft.mode === "withQuote" ? "withQuote" : "inKind",
    reserveBudget: draftAmount(draft.reserveBudget, decimals),
    minimumCreatorShares: draftAmount(draft.minimumCreatorShares, 18, seed),
    metadataURI: typeof uri === "string" && uri.length <= 2048 && /^(ipfs|https):\/\/[^\s]+$/i.test(uri.trim()) ? uri.trim() : "",
    antiSnipeEnabled: draft.antiSnipeEnabled === true,
  };
}

// Mount at the original form's review step. Scope wallet-bound results to the same
// backend, original form revision and wallet identity, including network switches.
export function OriginalLaunchReview(props: Props) {
  const { backend, snapshot, account, wrongNetwork, form } = props;
  if (!account || wrongNetwork || backend.manifest.chainId !== 31337 || snapshot.chainId !== 31337
    || !snapshot.account || !sameAddress(account, snapshot.account) || !sameAddress(snapshot.factory, backend.manifest.contracts.factory))
    return <Alert tone="warning">Connect the review wallet on the configured local fork.</Alert>;
  const storageKey = `fusion:launch-funding:v1:${snapshot.chainId}:${snapshot.factory.toLowerCase()}:${account.toLowerCase()}`;
  return <FundingReview key={JSON.stringify([storageKey, snapshot.quote.decimals, { ...form, imagePreview: undefined }])}
    {...props} account={account} storageKey={storageKey} />;
}

function FundingReview({ backend, snapshot, account, form, onConfirmed, onProgress, storageKey }: Props & { account: Address; storageKey: string }) {
  const [funding, setFunding] = useState<LaunchFunding>(() => {
    try {
      return validatedFunding(JSON.parse(window.localStorage.getItem(storageKey) ?? "null"), snapshot.quote.decimals, form.seed);
    } catch { return emptyFunding; }
  });
  const [review, setReview] = useState<Reviewed>();
  const [progress, setProgress] = useState<Progress>();
  const [error, setError] = useState("");
  const [mined, setMined] = useState<ExecutionResult>();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const active = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const currentBackend = useRef(backend);
  currentBackend.current = backend;
  const owner = useRef<LiveBackend>(undefined);
  const visible = owner.current === backend ? review : undefined;
  const change = (patch: Partial<LaunchFunding>) => {
    const next = { ...funding, ...patch };
    setFunding(next); setReview(undefined); setError("");
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(validatedFunding(next, snapshot.quote.decimals, form.seed)));
    } catch { /* Keep the draft editable when browser storage is unavailable. */ }
  };
  const run = async (action: "prepare" | "approve" | "execute") => {
    if (locked.current || mined) return;
    const current = () => active.current && currentBackend.current === backend;
    const report = (p: Progress) => {
      // LiveBackend confirms the event before this component checks receipt-block state.
      recordLaunchProgress(snapshot.chainId, snapshot.factory, account, action === "approve" ? "approval" : "create", p);
      if (current() && (action !== "execute" || p.stage !== "success")) {
        setProgress(p); onProgress?.(p, action === "approve" ? "approval" : "create");
      }
    };
    locked.current = true; setBusy(true); setError(""); setReview(undefined);
    try {
      let next: Review;
      if (action === "prepare") {
        report({ stage: "validating", message: "Reading constituent prices and preparing the native launch…" });
        next = await prepareOriginalLaunch(backend, account, form, funding);
      } else {
        if (!visible || (await backend.provider.getBlock(visible.block.number))?.hash !== visible.block.hash)
          throw new Error("Pricing block changed. Prepare a fresh review.");
        if (!current()) return;
        if (action === "execute") {
          const result = await backend.executeLaunch(visible.plan, report);
          if (current()) setMined(result);
          await verifyOriginalLaunch(backend, visible.plan, result);
          upsertActivity(snapshot.chainId, snapshot.factory, account, { hash: result.hash, kind: "create", status: "confirmed",
            at: Date.now(), block: result.blockNumber }, result.replacedHash);
          if (current()) {
            onProgress?.({ stage: "success", hash: result.hash, transactionStatus: "confirmed" }, "create");
            await onConfirmed(result);
          }
          return;
        }
        next = await reprepareApprovedLaunch(backend, visible, report);
      }
      const refreshed = await estimate(backend, next);
      if (current()) { owner.current = backend; setReview(refreshed); }
    } catch (e) { if (current()) setError(errorMessage(e)); }
    finally { locked.current = false; if (active.current) { setBusy(false); setProgress(undefined); } }
  };
  const symbol = snapshot.quote.symbol;
  const units = (raw: bigint) => formatTokenAmount(raw, snapshot.quote.decimals) + " " + symbol;
  return <Panel title="Review V5 launch" className="space-y-4">
    <fieldset disabled={busy || !!mined} className="space-y-3">
      <Select label="Basket funding" value={funding.mode} onChange={mode => change({ mode: mode as LaunchFunding["mode"] })}>
        <option value="inKind">Supply basket assets from wallet</option><option value="withQuote">Acquire basket with {symbol}</option>
      </Select>
      <button type="button" className="text-sm underline" onClick={() => {
        const metadata = {
          name: form.name.trim(), symbol: form.symbol.trim().toUpperCase(),
          description: form.description, image: form.image || form.imagePreview,
          external_url: form.website,
          links: Object.fromEntries((["website", "twitter", "telegram", "github", "youtube", "debox"] as const)
            .filter(key => form[key]).map(key => [key, form[key]])),
        };
        const url = URL.createObjectURL(new Blob([JSON.stringify(metadata, null, 2)], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = "portfolio-metadata.json";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }}>Download identity metadata</button>
      <Field label="Finalized metadata JSON URI" value={funding.metadataURI} onChange={metadataURI => change({ metadataURI })} placeholder="ipfs://… or https://…" />
      <Field label={`Reserve and creator share purchase budget (${symbol})`} value={funding.reserveBudget} onChange={reserveBudget => change({ reserveBudget })} />
      <Field label="Minimum creator shares" value={funding.minimumCreatorShares} onChange={minimumCreatorShares => change({ minimumCreatorShares })} />
      <label><input type="checkbox" checked={funding.antiSnipeEnabled} onChange={e => change({ antiSnipeEnabled: e.target.checked })} /> Enable native opening anti-snipe schedule</label>
      <p>Native taxes are permanent. V5 sets initial pool liquidity. {Number(form.dividends) > 0 && `Holder rewards pay in ${symbol} (${snapshot.quote.address}).`}</p>
      <Button disabled={busy || !!mined} onClick={() => void run("prepare")}>Prepare launch review</Button>
    </fieldset>
    <ProgressNotice progress={progress} />
    {mined && <p>Launch receipt {mined.hash} · block {mined.blockNumber}</p>}
    {error && <Alert tone="danger">{error}</Alert>}
    {visible && <div className="space-y-3 break-words text-sm">
      <p>Initial basket targets at block {visible.block.number}. Weights apply at launch. Spot marks exclude execution fees and price impact.</p>
      <ul>{visible.rows.map(r => <li key={r.address}>{formatTokenAmount(r.weightBps, 2)}% · {formatTokenAmount(r.amount, r.token.decimals)} {r.token.symbol} · {r.address} · {r.executionRoute ? "Settlement route validated" : "In-kind only"}</li>)}</ul>
      <p>Backing target {units(visible.backingBudget)}. Reserve purchase budget {units(visible.draft.quoteBudget)} for {formatTokenAmount(visible.reserveShares, 18)} reserve shares plus at least {funding.minimumCreatorShares} creator shares.</p>
      {visible.draft.maxQuote !== undefined && <p>Basket cap {units(visible.basketCap)} including {form.slippage}% slippage. Total settlement cap {units(visible.draft.maxQuote)}.</p>}
      <p>Native launch fee {formatTokenAmount(visible.plan.transaction.value, 18)} ETH. {visible.gas === undefined ? "Gas estimate available after funded simulation." : `Estimated launch gas ${visible.gas} units${visible.gasCost === undefined ? "" : " (" + formatTokenAmount(visible.gasCost, 18) + " ETH at the sampled fee rate)"}. Approval gas is separate.`}</p>
      <p>{visible.draft.name} ({visible.draft.symbol}) · metadata {visible.draft.metadataURI}</p>
      <p>Permanent buy fee {form.buyTax}% · sell fee {form.sellTax}%. Holder allocation {form.dividends}% of creator-side fees.
        The vault sends {visible.draft.revenue.accumulation}/{visible.draft.revenue.denominator} of its receipts to accumulation and {visible.draft.revenue.retirement}/{visible.draft.revenue.denominator} to retirement.
        {visible.draft.revenue.minStrategyQuote > 0n && ` Strategy threshold ${units(visible.draft.revenue.minStrategyQuote)}.`}</p>
      <p>Predicted vault {visible.plan.nativePlan?.predictedVault}<br />Predicted token {visible.plan.nativePlan?.predictedToken}</p>
      {visible.minimumHolding > 0n && <p>Dividend eligibility requires {formatTokenAmount(visible.minimumHolding, 18)} shares. {visible.minimumHolding > visible.draft.seedShares ? "This exceeds the entire initial outstanding supply." : visible.minimumHolding > visible.draft.minCreatorShares ? "The minimum creator allocation is below the eligibility threshold." : ""} {visible.minimumHolding <= visible.draft.seedShares && visible.minimumHolding * 20n > visible.draft.seedShares && "The threshold exceeds 5% of initial outstanding shares."}</p>}
      <ul>{visible.plan.approvals.map(a => <li key={a.token.address}>Wallet funding {formatTokenAmount(a.amount, a.token.decimals)} {a.token.symbol} · spender {a.spender} · {a.allowance < a.amount ? "approval needed" : "approved"}</li>)}</ul>
      {visible.plan.warnings.map((w, i) => <Alert key={i} tone="warning">{w.message}</Alert>)}
      {visible.plan.blockers.map((b, i) => <Alert key={i} tone="danger">{b.message}</Alert>)}
      <p>Simulation {visible.plan.simulation} · block {visible.plan.binding.block.number}</p>
      {visible.plan.simulation === "needs-approval" && <Button disabled={busy || !!visible.plan.blockers.length} onClick={() => void run("approve")}>Approve bounded amounts and reprepare</Button>}
      {visible.plan.simulation === "passed" && <Button disabled={busy || !!visible.plan.blockers.length} onClick={() => void run("execute")}>Confirm reviewed launch</Button>}
    </div>}
  </Panel>;
}
