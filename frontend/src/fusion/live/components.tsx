"use client";
import type { ReactNode } from "react";
import { Alert, Button, Input, StatusBadge } from "@/src/ui";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID, BLOCK_EXPLORER_URL } from "../../config/constants";
import { Amount } from "../ui/Amount";
import type { LiveSnapshot, PreparedAction, Progress, TokenMeta } from "./types";

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const stringify = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
function amount(raw: bigint | undefined, token: Pick<TokenMeta, "decimals" | "symbol">, places?: number, up?: boolean) {
  return <Amount raw={raw} token={token} places={places} up={up} />;
}
export function Panel({
  title,
  children,
  className = "",
}: {
  title?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`rounded-xl border border-white/10 bg-[#0A0C0B] p-4 sm:p-5 ${className}`}>
      {title && <h2 className="mb-4 text-lg font-black uppercase tracking-tight">{title}</h2>}
      {children}
    </section>
  );
}
export function Field({
  label,
  value,
  onChange,
  hint,
  placeholder,
  disabled,
  type = "text",
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  hint?: string;
  placeholder?: string;
  disabled?: boolean;
  type?: string;
}) {
  return (
    <label className="block space-y-1.5 text-sm">
      <span className="font-semibold text-neutral-300">{label}</span>
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        type={type}
        autoComplete="off"
      />
      {hint && <span className="block text-xs leading-5 text-neutral-500">{hint}</span>}
    </label>
  );
}
export function Select({
  label,
  value,
  onChange,
  children,
  disabled,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className="block space-y-1.5 text-sm">
      <span className="font-semibold text-neutral-300">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        className="h-11 w-full rounded-md border border-neutral-700 bg-black px-3 text-sm"
      >
        {children}
      </select>
    </label>
  );
}
function Stat({ label, value, detail }: { label: string; value: ReactNode; detail?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-white/10 bg-black/30 p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">{label}</p>
      <p className="mt-2 break-words font-mono text-lg font-semibold">{value}</p>
      {detail && <p className="mt-1 text-xs text-neutral-500">{detail}</p>}
    </div>
  );
}
function ExplorerLink({ chainId, hash, children }: { chainId: number; hash: string; children?: ReactNode }) {
  return chainId === BASE_CHAIN_ID ? (
    <a
      className="break-all text-lime-300 underline underline-offset-4"
      href={`${BLOCK_EXPLORER_URL}/${hash.length === 66 ? "tx" : "address"}/${hash}`}
      target="_blank"
      rel="noreferrer"
    >
      {children || short(hash)}
    </a>
  ) : (
    <span className="break-all font-mono">{children || short(hash)}</span>
  );
}
export function ProgressNotice({ progress }: { progress?: Progress }) {
  return progress ? (
    <Alert>
      {progress.message || progress.stage.replaceAll("_", " ")}
      {progress.hash && <span className="ml-2 font-mono text-xs">{short(progress.hash)}</span>}
    </Alert>
  ) : null;
}
export function PlanReview({
  plan,
  snapshot,
  busy,
  onApprove,
  onExecute,
  onRefresh,
}: {
  plan: PreparedAction;
  snapshot: LiveSnapshot;
  busy: boolean;
  onApprove(): void;
  onExecute(): void;
  onRefresh(): void;
}) {
  const market = snapshot.markets.find((m) => m.vault.toLowerCase() === plan.request?.vault.toLowerCase());
  const outstandingApprovals = plan.approvals.filter((a) => a.allowance < a.amount);
  const reviewTime = snapshot.chainId === ANVIL_CHAIN_ID ? snapshot.block.timestamp : Math.floor(Date.now() / 1000);
  const expired = plan.binding.expiresAt <= reviewTime;
  return (
    <Panel title="Review transaction" className="space-y-4 border-lime-400/30">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StatusBadge tone={plan.simulation === "passed" && !plan.quoteOnly ? "success" : "warning"}>
          {plan.quoteOnly ? "Quote preparation" : plan.simulation.replaceAll("-", " ")}
        </StatusBadge>
        <span className="text-xs text-neutral-500">
          Block {plan.binding.block.number.toLocaleString()} · valid until{" "}
          {new Date(plan.binding.expiresAt * 1000).toLocaleTimeString()}
        </span>
      </div>
      {plan.request && (plan.request.kind === "depositUsdt" || plan.request.kind === "redeemUsdt") && market && (
        <div className="space-y-1 text-sm">
          <p>
            Shares to {plan.request.kind === "depositUsdt" ? "mint" : "redeem"} ·{" "}
            {amount(plan.request.shares, market.token)}
          </p>
          {plan.request.kind === "depositUsdt" ? (
            <>
              <p>
                Basket purchase budget · {amount(plan.request.quoteBudget, { symbol: "USDC", decimals: 6 }, 2, true)}
              </p>
              <p>Maximum gross input · {amount(plan.request.maxUsdt, { symbol: "USDT", decimals: 6 }, 2, true)}</p>
            </>
          ) : (
            !plan.quoteOnly && <p>Minimum received · {amount(plan.request.minUsdt, { symbol: "USDT", decimals: 6 })}</p>
          )}
          {plan.preview.expectedUsdt !== undefined && (
            <p>
              Simulated {plan.request.kind === "depositUsdt" ? "net spend" : "proceeds"} ·{" "}
              {amount(plan.preview.expectedUsdt, { symbol: "USDT", decimals: 6 })}
            </p>
          )}
        </div>
      )}
      {plan.kind !== "depositUsdt" && plan.preview.expectedShares !== undefined && (
        <Stat
          label={plan.kind === "create" ? "Minimum creator shares" : "Expected shares"}
          value={amount(
            plan.preview.expectedShares,
            market?.token ?? { decimals: 18, symbol: plan.nativePlan?.launchConfig.symbol || "shares" },
          )}
        />
      )}
      {plan.preview.expectedQuote !== undefined && (
        <Stat label="Expected settlement amount" value={amount(plan.preview.expectedQuote, snapshot.quote)} />
      )}
      {plan.preview.strategyQuote !== undefined && (
        <p className="text-sm text-neutral-400">Strategy cash: {amount(plan.preview.strategyQuote, snapshot.quote)}</p>
      )}
      {plan.preview.collateral && market && (
        <ul className="space-y-1 text-sm">
          {plan.preview.collateral.map((q, i) => (
            <li key={i} className="flex justify-between">
              <span className="text-neutral-500">{market.assets[i]?.symbol}</span>
              <span title={q.toString()}>{market.assets[i] ? amount(q, market.assets[i]) : q.toString()}</span>
            </li>
          ))}
        </ul>
      )}
      {plan.request && "minOut" in plan.request && !plan.quoteOnly && (
        <p className="text-sm text-neutral-400">
          Minimum received:{" "}
          {amount(plan.request.minOut, plan.request.kind === "poolBuy" && market ? market.token : snapshot.quote)}
        </p>
      )}
      {plan.request && "minQuote" in plan.request && plan.request.minQuote !== undefined && (
        <p className="text-sm text-neutral-400">
          Minimum settlement received: {amount(plan.request.minQuote, snapshot.quote)}
        </p>
      )}
      {plan.request && "maxQuote" in plan.request && (
        <p className="text-sm text-neutral-400">
          Maximum spend: {amount(plan.request.maxQuote, snapshot.quote, undefined, true)}
        </p>
      )}
      {plan.nativePlan && (
        <div className="space-y-2 text-sm">
          <p>
            Predicted token: <span className="break-all font-mono text-lime-300">{plan.nativePlan.predictedToken}</span>
          </p>
          <p>
            Predicted vault: <span className="break-all font-mono">{plan.nativePlan.predictedVault}</span>
          </p>
          <p>
            Basket backing covers{" "}
            {amount(plan.nativePlan.launchConfig.seedShares, {
              decimals: 18,
              symbol: plan.nativePlan.launchConfig.symbol,
            })}{" "}
            outstanding shares.
          </p>
          <p>Native purchase budget: {amount(plan.nativePlan.launchConfig.quoteBudget, snapshot.quote)}</p>
        </div>
      )}
      {plan.transaction.value > 0n && (
        <p className="text-sm">
          Native launch payment: {amount(plan.transaction.value, { decimals: 18, symbol: "ETH" })}, plus gas.
        </p>
      )}
      {plan.approvals.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-bold uppercase text-neutral-500">Token spending limits</h3>
          {plan.approvals.map((a) => (
            <div key={`${a.token.address}:${a.spender}`} className="text-xs text-neutral-400">
              <span className="text-white">{amount(a.amount, a.token, a.token.decimals)}</span> · spender{" "}
              <ExplorerLink chainId={snapshot.chainId} hash={a.spender} /> ·{" "}
              {a.allowance >= a.amount ? "approved" : "approval needed"}
            </div>
          ))}
        </div>
      )}
      {plan.warnings.map((issue, i) => (
        <Alert key={`${issue.code}:${i}`} tone="warning">
          {issue.message}
        </Alert>
      ))}
      {plan.blockers.map((issue, i) => (
        <Alert key={`${issue.code}:${i}`} tone="danger">
          {issue.message}
        </Alert>
      ))}
      {expired && <Alert tone="warning">This preview expired. Refresh it before continuing.</Alert>}
      <div className="flex flex-wrap gap-2">
        {outstandingApprovals.length > 0 && (
          <Button
            disabled={busy || expired || plan.blockers.length > 0 || plan.approvals.some((a) => a.balance < a.amount)}
            onClick={onApprove}
          >
            Approve bounded amounts
          </Button>
        )}
        <Button
          disabled={
            busy ||
            expired ||
            plan.simulation !== "passed" ||
            !!plan.quoteOnly ||
            outstandingApprovals.length > 0 ||
            plan.blockers.length > 0
          }
          onClick={onExecute}
        >
          Confirm {plan.kind === "create" ? "launch" : "transaction"}
        </Button>
        <Button variant="outline" disabled={busy} onClick={onRefresh}>
          Refresh preview
        </Button>
      </div>
      {outstandingApprovals.length > 0 && (
        <p className="text-xs leading-5 text-neutral-500">
          Approval only sets the displayed spending limit. The app then refreshes and simulates the transaction for
          another review before you submit it.
        </p>
      )}
      <details className="text-xs text-neutral-500">
        <summary className="cursor-pointer">Contract call details</summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all">
          {stringify({ chainId: plan.binding.chainId, from: plan.binding.account, ...plan.transaction })}
        </pre>
      </details>
    </Panel>
  );
}
