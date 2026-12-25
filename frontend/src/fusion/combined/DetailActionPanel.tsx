"use client";
import { useState } from "react";
import { Check, ExternalLink, RefreshCw, Rocket, Wallet } from "lucide-react";
import { Alert } from "@/src/ui";
import type { Address } from "../core";
import { formatTokenAmount } from "../live/units";
import type { Ctx, Ui } from "../shell/context";
import { amountText } from "../ui/Amount";
import { cx } from "../ui/classNames";
import { ChipRow } from "../ui/ChipRow";
import { Field } from "../ui/Field";
import { tokenText } from "./ReviewStep";
import type {
  Availability,
  CombinedDetail,
  CombinedPort,
  DetailActionModel,
  DetailIntent,
  PreparedDetailAction,
  TokenAmount,
} from "./types";
import { flowCta } from "./view";

export const DETAIL_PANEL = "border border-white/[0.08] bg-[#0A0C0B] p-4 sm:p-5";
const TAB = "h-10 border border-white/15 px-4 text-sm hover:border-white/30 disabled:opacity-40";
const TAB_ON = "border-[var(--fusion-accent,#D0FF00)]/60 text-[var(--fusion-accent,#D0FF00)]";
const PRIMARY =
  "flex h-11 items-center gap-2 border border-[var(--fusion-accent,#D0FF00)]/40 bg-[var(--fusion-accent,#D0FF00)] px-5 text-sm font-bold text-[#0A0C0B] disabled:cursor-not-allowed disabled:opacity-40";
const ICONS = { wallet: Wallet, rocket: Rocket, refresh: RefreshCw, check: Check, open: ExternalLink };

type Mode = "deposit" | "redeem";
const SHARE_PRESETS = [25, 50, 75, 100] as const;
/** A share of the balance in exact token units; Max is the full balance, never a rounded-down display value. */
const portion = (held: TokenAmount, pct: number) =>
  formatTokenAmount((held.amount * BigInt(pct)) / 100n, held.decimals);
type Receive = Extract<DetailIntent, { kind: "redeem" }>["receive"];

function QuoteRows({ ui, prepared }: { ui: Ui; prepared: PreparedDetailAction }) {
  return (
    <dl className="mt-5 space-y-3 border-t border-white/[0.08] pt-4 text-xs">
      <div className="flex justify-between gap-3">
        <dt className="text-[#9BA19A]">{ui.t("combined.detail.pay")}</dt>
        <dd className="break-all text-right font-mono">{tokenText(prepared.pay)}</dd>
      </div>
      {prepared.receive.map((row) => (
        <div key={row.token.address} className="flex justify-between gap-3">
          <dt className="text-[#9BA19A]">{row.token.symbol}</dt>
          <dd className="break-all text-right font-mono">
            {tokenText(row.estimated)}
            <span className="block text-[#7C827C]">
              {ui.t("combined.review.min", { amount: amountText({ raw: row.minimum.amount, token: row.minimum }) })}
            </span>
          </dd>
        </div>
      ))}
      {prepared.costs.kind === "some"
        ? prepared.costs.value.map((cost) => (
            <div key={cost.label} className="flex justify-between gap-3">
              <dt className="text-[#9BA19A]">{cost.label}</dt>
              <dd className="break-all text-right font-mono">{tokenText(cost.amount)}</dd>
            </div>
          ))
        : null}
      <div className="flex justify-between gap-3">
        <dt className="text-[#9BA19A]">{ui.t("combined.review.gas")}</dt>
        <dd className="text-right font-mono">
          {prepared.gas.kind === "some" ? tokenText(prepared.gas.value) : ui.t("combined.review.gasWallet")}
        </dd>
      </div>
      <p className="text-[#7C827C]">
        {ui.t("combined.review.expires", { time: new Date(prepared.expiresAtMs).toLocaleTimeString() })}
      </p>
    </dl>
  );
}

function StateNote({ ui, model }: { ui: Ui; model: DetailActionModel }) {
  const state = model.state;
  switch (state.step) {
    case "blocked":
      return <Alert tone="warning">{state.reason}</Alert>;
    case "stale":
      return <Alert tone="warning">{ui.t("combined.detail.stale")}</Alert>;
    case "pending":
      return (
        <Alert tone="warning">
          {ui.t("combined.detail.pending")}
          <span className="mt-1 block break-all font-mono text-xs">{state.hash}</span>
        </Alert>
      );
    case "failed":
      return <Alert tone="danger">{state.message}</Alert>;
    case "confirming":
    case "verifying":
      return (
        <p role="status" className="break-all text-xs text-[#9BA19A]">
          {state.hash}
        </p>
      );
    case "done":
      return <Alert tone="success">{ui.t("combined.detail.done")}</Alert>;
    case "prepared":
      return state.approval === "required" ? (
        <Alert tone="info">{ui.t("combined.review.approval")}</Alert>
      ) : state.notice.kind === "some" ? (
        <Alert tone="info">{state.notice.value}</Alert>
      ) : null;
    case "wallet":
    case "ready":
    case "preparing":
    case "approving":
    case "signing":
      return null;
  }
}

const unavailable = (availability: Availability) =>
  availability.status === "unavailable" ? availability.reason : undefined;

/** Deposit and redeem for a combined portfolio. In-kind redemption is the default when the deployment allows it. */
export function DetailActionPanel({
  ctx,
  port,
  portfolio,
  detail,
}: {
  ctx: Ctx;
  port: CombinedPort;
  portfolio: Address;
  detail: CombinedDetail;
}) {
  const { ui } = ctx;
  const inKindBlocked = unavailable(detail.capabilities.redeemInKind);
  const usdcBlocked = unavailable(detail.capabilities.redeemUsdc);
  const [mode, setMode] = useState<Mode>("deposit");
  const [usdc, setUsdc] = useState("100");
  const [shares, setShares] = useState(() =>
    detail.userShares.kind === "some"
      ? formatTokenAmount(detail.userShares.value.amount, detail.userShares.value.decimals)
      : "",
  );
  const [receive, setReceive] = useState<Receive>(inKindBlocked && !usdcBlocked ? "usdc" : "in-kind");
  const held =
    detail.userShares.kind === "some" && detail.userShares.value.amount > 0n ? detail.userShares.value : undefined;
  const intent: DetailIntent = mode === "deposit" ? { kind: "deposit", usdc } : { kind: "redeem", shares, receive };
  const model = port.useDetailAction(portfolio, intent);
  const state = model.state;
  const prepared = "prepared" in state ? state.prepared : undefined;
  // A finished action leaves the panel ready for the next one.
  const cta = flowCta(state.step === "done" ? { step: "ready" } : state, LABELS[mode]);
  const Icon = ICONS[cta.icon];
  const busy = cta.busy;
  const blocked =
    mode === "deposit" ? unavailable(detail.capabilities.deposit) : receive === "in-kind" ? inKindBlocked : usdcBlocked;
  const run = () => {
    switch (cta.action) {
      case "connect":
        return ctx.connect();
      case "switch":
        return ctx.switchNetwork();
      case "prepare":
        return model.actions.prepare();
      case "approve":
        return model.actions.approve();
      case "submit":
        return model.actions.submit();
      case "check-status":
        return model.actions.checkStatus();
      case "open":
      case "none":
        return;
    }
  };

  if (detail.state === "closed")
    return (
      <section className={DETAIL_PANEL}>
        <p className="text-sm text-[#9BA19A]">{ui.t("combined.detail.closed")}</p>
      </section>
    );
  return (
    <section
      className={DETAIL_PANEL}
      aria-label={ui.t(mode === "deposit" ? "combined.detail.deposit" : "combined.detail.redeem")}
    >
      <div role="group" className="grid grid-cols-2 gap-2">
        {(["deposit", "redeem"] as const).map((next) => (
          <button
            key={next}
            type="button"
            aria-pressed={mode === next}
            disabled={busy}
            onClick={() => setMode(next)}
            className={cx(TAB, mode === next && TAB_ON)}
          >
            {ui.t(`combined.detail.${next}`)}
          </button>
        ))}
      </div>
      {mode === "redeem" ? (
        <fieldset className="mt-4">
          <legend className="text-xs text-[#9BA19A]">{ui.t("combined.detail.receive")}</legend>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(["in-kind", "usdc"] as const).map((option) => {
              const reason = option === "in-kind" ? inKindBlocked : usdcBlocked;
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={receive === option}
                  disabled={busy || !!reason}
                  title={reason}
                  onClick={() => setReceive(option)}
                  className={cx(TAB, receive === option && TAB_ON)}
                >
                  {ui.t(option === "in-kind" ? "combined.detail.inKind" : "combined.detail.usdc")}
                </button>
              );
            })}
          </div>
          {receive === "in-kind" ? (
            <p className="mt-2 text-xs leading-5 text-[#7C827C]">{ui.t("combined.detail.inKindNote")}</p>
          ) : null}
          {(
            [
              ["in-kind", inKindBlocked],
              ["usdc", usdcBlocked],
            ] as const
          ).map(([option, reason]) =>
            reason && receive !== option ? (
              <p key={option} className="mt-2 text-xs leading-5 text-[#F0B90B]">
                {ui.t("combined.detail.actionUnavailable", {
                  action: ui.t(option === "in-kind" ? "combined.detail.inKind" : "combined.detail.usdc"),
                  reason,
                })}
              </p>
            ) : null,
          )}
        </fieldset>
      ) : null}
      <div className="mt-4">
        {mode === "deposit" ? (
          <Field
            id="combined-detail-usdc"
            label={ui.t("combined.detail.depositAmount")}
            suffix="USDC"
            value={usdc}
            onChange={setUsdc}
          />
        ) : (
          <>
            <Field
              id="combined-detail-shares"
              label={ui.t("combined.detail.redeemAmount")}
              suffix={detail.portfolio.symbol}
              value={shares}
              onChange={setShares}
            />
            {held ? (
              <div className="mt-2">
                <ChipRow
                  label={ui.t("combined.detail.redeemAmount")}
                  options={[...SHARE_PRESETS]}
                  value={SHARE_PRESETS.find((pct) => portion(held, pct) === shares) ?? null}
                  format={(pct) => (pct === 100 ? ui.t("trade.max") : `${pct}%`)}
                  onChange={(pct) => setShares(portion(held, pct))}
                />
              </div>
            ) : null}
          </>
        )}
      </div>
      {blocked ? (
        <p className="mt-3 text-xs text-[#F0B90B]">
          {ui.t("combined.detail.actionUnavailable", { action: ui.t(`combined.detail.${mode}`), reason: blocked })}
        </p>
      ) : null}
      {prepared ? <QuoteRows ui={ui} prepared={prepared} /> : null}
      <div className="mt-4 empty:hidden">
        <StateNote ui={ui} model={model} />
      </div>
      <div className="mt-5 flex justify-end">
        <button
          type="button"
          className={PRIMARY}
          onClick={run}
          disabled={busy || cta.action === "none" || (!!blocked && cta.action === "prepare")}
          aria-busy={busy || undefined}
        >
          <Icon aria-hidden="true" className={cx("h-4 w-4", busy && "animate-spin")} />
          {ui.t(cta.label)}
        </button>
      </div>
      <p className="mt-3 text-xs leading-5 text-[#9BA19A]">
        {ui.t(mode === "deposit" ? "combined.detail.depositNote" : "combined.detail.redeemNote")}
      </p>
    </section>
  );
}

const LABELS = {
  deposit: {
    prepare: "combined.detail.cta.prepare",
    preparing: "combined.detail.cta.preparing",
    submit: "combined.detail.cta.deposit",
    refresh: "combined.detail.cta.refresh",
    check: "combined.detail.cta.check",
  },
  redeem: {
    prepare: "combined.detail.cta.prepare",
    preparing: "combined.detail.cta.preparing",
    submit: "combined.detail.cta.redeem",
    refresh: "combined.detail.cta.refresh",
    check: "combined.detail.cta.check",
  },
} as const;
