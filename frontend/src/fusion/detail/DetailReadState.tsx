"use client";
import { none, type AssetRow } from "@fusion/catalog-contracts";
import { RefreshCw } from "lucide-react";
import { rowAddress, rowImage, unitValueCell } from "../assetTable/cells";
import type { Ui } from "../shell/context";
import { type DetailError, detailErrorKey } from "../shell/useTokenDetail";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { StateNotice } from "../ui/StateNotice";
import { TokenAvatar } from "../ui/TokenAvatar";
import { R_PANEL } from "../ui/tokens";
import { BackButton } from "./BackButton";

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
export function DetailReadState({
  ui,
  state,
  row,
  onBack,
  onRetry,
}: {
  ui: Ui;
  state: { status: "loading" } | { status: "failed"; error: Pick<DetailError, "code"> };
  /** The market's public row, when known. */
  row?: AssetRow;
  onBack: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="space-y-4">
      {state.status === "failed" ? <BackButton t={ui.t} onBack={onBack} /> : null}
      {state.status === "failed" ? (
        <StateNotice
          tone="danger"
          live="assertive"
          title={ui.t("detail.failedTitle")}
          body={ui.t(detailErrorKey(state.error.code))}
          action={<RetryButton ui={ui} onRetry={onRetry} />}
        />
      ) : (
        <LoadingMarket ui={ui} row={row} onBack={onBack} />
      )}
    </div>
  );
}

const block = "block animate-pulse bg-white/10";
const panel = cx(R_PANEL, "border border-white/[0.08] bg-panel p-4 sm:p-5");
const caption = "font-mono text-micro font-bold uppercase tracking-wider text-muted";

/** The opened market's layout with what the list already knows; everything else holds its place. */
function LoadingMarket({ ui, row, onBack }: { ui: Ui; row?: AssetRow; onBack: () => void }) {
  const unit = row && unitValueCell(ui, row);
  const image = row ? rowImage(row) : none<string>();
  const price = row?.valuation.primary;
  // Only a value on the same basis may stand under this caption.
  const backing =
    unit?.kind === "value" &&
    (price?.status === "available" || price?.status === "stale") &&
    price.value.basis === "nav-per-share"
      ? unit
      : undefined;
  return (
    <div data-fusion-market-loading="" aria-busy="true" className="space-y-4">
      <span role="status" className="sr-only">
        {ui.t("detail.loading")}
      </span>
      <section className={cx(panel, "pt-2 sm:pt-3")}>
        <BackButton t={ui.t} onBack={onBack} />
        <div className="mt-1 flex flex-wrap items-start justify-between gap-4 lg:mt-2">
          <div className="flex min-w-0 items-start gap-3">
            {row ? (
              <TokenAvatar
                seed={rowAddress(row)}
                symbol={row.metadata.symbol}
                size="md"
                src={image.kind === "some" ? image.value : undefined}
              />
            ) : (
              <span aria-hidden="true" className={cx(block, "h-12 w-12 shrink-0")} />
            )}
            <div className="min-w-0">
              {row ? (
                <>
                  <h2 className="text-2xl font-black">{row.metadata.symbol}</h2>
                  <p>{row.metadata.name}</p>
                </>
              ) : (
                <span aria-hidden="true">
                  <span className={cx(block, "my-1 h-6 w-28")} />
                  <span className={cx(block, "my-1 h-4 w-44")} />
                </span>
              )}
              <span aria-hidden="true" className={cx(block, "my-1 h-3 w-24")} />
            </div>
          </div>
          <div className="text-right">
            <p className={caption}>{ui.t("market.perShare")}</p>
            {backing ? (
              <p title={backing.title} className={cx("font-mono text-xl font-bold", backing.stale && "opacity-60")}>
                {backing.text}
              </p>
            ) : (
              <span aria-hidden="true" className={cx(block, "my-1 ml-auto h-5 w-32")} />
            )}
          </div>
        </div>
        <div
          aria-hidden="true"
          className="mt-4 grid grid-cols-2 gap-px border border-white/[0.06] bg-white/[0.06] sm:grid-cols-3"
        >
          {["market.spot", "market.outstanding", "market.yours"].map((name) => (
            <div key={name} className="min-w-0 bg-panel p-3">
              <span className={cx(caption, "block")}>{ui.t(name)}</span>
              <span className={cx(block, "mt-1.5 h-4 w-24")} />
            </div>
          ))}
        </div>
      </section>
      <div aria-hidden="true" className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className={cx(panel, "h-[430px] lg:col-start-2 lg:row-start-1")}>
          <span className={cx(block, "h-5 w-36")} />
          <span className={cx(block, "mt-4 h-11 w-full")} />
          <span className={cx(block, "mt-8 h-11 w-full")} />
          <span className={cx(block, "mt-8 h-11 w-full")} />
          <span className={cx(block, "mt-6 h-16 w-full")} />
        </section>
        <section className={cx(panel, "lg:col-start-1 lg:row-start-1")}>
          <span className={cx(block, "h-5 w-36")} />
          <div className="mt-3 divide-y divide-white/[0.06]">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 py-4">
                <span className={cx(block, "h-7 w-7 shrink-0")} />
                <span className="flex-1">
                  <span className={cx(block, "h-3 w-32")} />
                  <span className={cx(block, "mt-2 h-3 w-48")} />
                </span>
                <span className={cx(block, "h-3 w-16")} />
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

/** A refresh of an open detail failed: the last verified read stays visible, labelled as such. */
export function DetailRefreshWarning({ ui, error, onRetry }: { ui: Ui; error: DetailError; onRetry: () => void }) {
  return (
    <StateNotice
      tone="warning"
      title={ui.t("detail.staleTitle")}
      body={`${ui.t(detailErrorKey(error.code))} ${ui.t("detail.staleBody")}`}
      action={<RetryButton ui={ui} onRetry={onRetry} />}
    />
  );
}
