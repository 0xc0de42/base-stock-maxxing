"use client";
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { X, Zap } from "lucide-react";
import { NestedVaultFeeNote, StrategyFeeDisclosure, VaultFeeBreakdown } from "../index/VaultFeeBreakdown";
import { strategyFeesComplete } from "../index/vaultFees";
import type { QuickBuyPort } from "../ports";
import type { Ui } from "../shell/context";
import { AddressText } from "../ui/AddressText";
import { Amount } from "../ui/Amount";
import { Button } from "../ui/Button";
import { ACCENT_TEXT } from "../ui/tokens";

export type QuickBuyReview = NonNullable<QuickBuyPort["review"]>;

const USDC = { symbol: "USDC", decimals: 6 };
/** Fusion index shares are 18-decimal tokens. */
const SHARE_DECIMALS = 18;
const FOCUSABLE = "button:not(:disabled),a[href],input:not(:disabled),[tabindex]:not([tabindex='-1'])";

/** Compact H0 review of a prepared Quick Buy. Nothing here is recomputed: every amount comes from the quote. */
export function QuickBuyReviewDialog({
  ui,
  review,
  onConfirm,
  onCancel,
}: {
  ui: Ui;
  review: QuickBuyReview;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { intent, quote } = review;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const fees = quote.fees;
  // A version 6 quote can be signed only after its strategy credits add up to the vault's fee.
  const strategy = !!fees?.strategy;
  const feesMissing = strategy && !strategyFeesComplete(fees);
  // The dialog is fixed, so focusing it must not scroll the page underneath.
  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, [review]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== "Tab" || !dialogRef.current) return;
    const items = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = items[0],
      last = items[items.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  };

  const row = (label: string, value: ReactNode, strong = false) => (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-[#9BA19A]">{label}</dt>
      <dd className={`min-w-0 text-right font-mono tabular-nums [overflow-wrap:anywhere] ${strong ? "font-bold" : ""}`}>
        {value}
      </dd>
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-[90] flex items-end justify-center bg-black/70 sm:items-center sm:p-4"
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Quick Buy review"
        tabIndex={-1}
        data-fusion-pop=""
        onKeyDown={onKeyDown}
        onClick={(event) => event.stopPropagation()}
        className="flex max-h-[85dvh] w-full flex-col border-t-2 border-white/80 bg-[#0A0C0B] outline-none sm:max-w-[420px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
      >
        <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
          <h2 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
            <Zap aria-hidden="true" className={`h-4 w-4 ${ACCENT_TEXT}`} />
            Quick Buy review
          </h2>
          <button
            type="button"
            aria-label={ui.t("common.close")}
            onClick={onCancel}
            className="grid h-8 w-8 place-items-center text-[#9BA19A] hover:text-white"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-3 overflow-y-auto overscroll-contain p-4 text-xs">
          <dl className="space-y-2">
            {row("Portfolio", intent.symbol, true)}
            <div className="flex items-center justify-between gap-3">
              <dt className="text-[#9BA19A]">Vault</dt>
              <dd className="min-w-0">
                <AddressText address={quote.to} />
              </dd>
            </div>
            {row("Maximum USDC", <Amount raw={quote.maxUsdc} token={USDC} up />, true)}
            {row(
              "Expected shares",
              <Amount raw={quote.shares} token={{ symbol: intent.symbol, decimals: SHARE_DECIMALS }} />,
            )}
            {row("Slippage protection", `${intent.slippage}%`)}
          </dl>
          {fees && !feesMissing ? <VaultFeeBreakdown kind="deposit" fees={fees} /> : null}
          <NestedVaultFeeNote quote={quote} />
          {strategy ? <StrategyFeeDisclosure t={(key) => ui.t(key)} /> : null}
          {feesMissing ? (
            <p role="alert" className="text-xs text-[#F0B90B]">
              {ui.t("vaultFee.v6.tradeMismatch")}
            </p>
          ) : null}
          <p className="leading-5 text-[#7C827C]">{ui.t("qb.note")} Gas is additional.</p>
        </div>
        <div className="flex items-center gap-2 border-t border-white/10 px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:pb-3">
          <Button data-fusion-btn="secondary" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button data-fusion-btn="primary" className="flex-1" disabled={feesMissing} onClick={onConfirm}>
            Confirm buy
          </Button>
        </div>
      </div>
    </div>
  );
}
