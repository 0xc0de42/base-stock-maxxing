"use client";
import { ArrowLeft, RefreshCw } from "lucide-react";
import type { Ui } from "../shell/context";
import { type DetailError, detailErrorKey } from "../shell/useTokenDetail";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { StateNotice } from "../ui/StateNotice";
import { R_PANEL } from "../ui/tokens";

function BackLink({ ui, onBack }: { ui: Ui; onBack: () => void }) {
  return (
    <button type="button" onClick={onBack} className="flex items-center gap-2 text-sm">
      <ArrowLeft aria-hidden="true" className="h-4 w-4" />{ui.t("discover.title")}
    </button>
  );
}

function RetryButton({ ui, onRetry }: { ui: Ui; onRetry: () => void }) {
  return (
    <Button data-fusion-btn="secondary" variant="outline" onClick={onRetry} className="w-full sm:w-auto">
      <RefreshCw aria-hidden="true" className="h-4 w-4" />
      {ui.t("load.retry")}
    </Button>
  );
}

/** The selected market's on-demand read, before it can render: loading, or a failure with retry.
 * Independent of the public table, which keeps its own rows and status. */
export function DetailReadState({ ui, state, onBack, onRetry }: {
  ui: Ui;
  state: { status: "loading" } | { status: "failed"; error: DetailError };
  onBack: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="space-y-4">
      <BackLink ui={ui} onBack={onBack} />
      {state.status === "failed" ? (
        <StateNotice tone="danger" live="assertive" title={ui.t("detail.failedTitle")}
          body={ui.t(detailErrorKey(state.error.code))} action={<RetryButton ui={ui} onRetry={onRetry} />} />
      ) : (
        <div role="status" aria-live="polite" aria-busy="true"
          className={cx(R_PANEL, "space-y-3 border border-white/[0.08] bg-[#0A0C0B] p-4")}>
          <span className="font-mono text-xs uppercase tracking-wider text-[#9BA19A]">{ui.t("detail.loading")}</span>
          <span aria-hidden="true" className="flex items-center gap-3">
            <span className="h-12 w-12 shrink-0 animate-pulse bg-white/10" />
            <span className="flex-1 space-y-2">
              <span className="block h-4 w-40 animate-pulse bg-white/10" />
              <span className="block h-3 w-56 animate-pulse bg-white/[0.06]" />
            </span>
          </span>
          <span aria-hidden="true" className="grid grid-cols-2 gap-px border border-white/[0.06] bg-white/[0.06]">
            {[0, 1, 2, 3].map(cell => <span key={cell} className="block h-14 animate-pulse bg-[#0A0C0B]" />)}
          </span>
        </div>
      )}
    </div>
  );
}

/** A refresh of an open detail failed: the last verified read stays visible, labelled as such. */
export function DetailRefreshWarning({ ui, error, onRetry }: { ui: Ui; error: DetailError; onRetry: () => void }) {
  return (
    <StateNotice tone="warning" title={ui.t("detail.staleTitle")}
      body={`${ui.t(detailErrorKey(error.code))} ${ui.t("detail.staleBody")}`} action={<RetryButton ui={ui} onRetry={onRetry} />} />
  );
}
