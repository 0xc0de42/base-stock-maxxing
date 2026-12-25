"use client";
import { RefreshCw } from "lucide-react";
import { assertNever } from "@fusion/catalog-contracts";
import type { AssetClientError } from "../assets/client";
import type { AssetDataValue } from "../assets/store";
import type { Ui } from "../shell/context";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { StateNotice } from "../ui/StateNotice";
import { TEXT_DIM, TEXT_WARNING } from "../ui/tokens";

/** Message key for an expected load failure; every client error code is named. */
export function assetErrorKey(error: AssetClientError): string {
  switch (error.code) {
    case "INVALID_QUERY":
    case "UNSUPPORTED_DEPLOYMENT":
    case "UNSUPPORTED_SORT":
    case "STALE_CURSOR":
    case "ASSETS_UNAVAILABLE":
    case "CANCELLED":
    case "NETWORK_ERROR":
    case "INVALID_CONTRACT":
      return `table.error.${error.code}`;
    default:
      return assertNever(error);
  }
}

/** Read state of a table: a failure with retry, an offered update, or a plain refresh control.
 * Rows qualify their own metrics; a source outage is one line because it affects what the list can show. */
export function AssetDataStatus({
  ui,
  data,
  subject,
  notice,
  className,
}: {
  ui: Ui;
  data: AssetDataValue;
  subject: "markets" | "assets";
  /** One line about the rows themselves, such as how old their prices are. */
  notice?: string;
  className?: string;
}) {
  const { state, snapshot } = data;
  const refresh = (label: string) => (
    <button
      type="button"
      onClick={data.refresh}
      disabled={state.status === "refreshing" || state.status === "loading"}
      className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-white disabled:opacity-50"
    >
      <RefreshCw aria-hidden="true" className={cx("h-3 w-3", state.status === "refreshing" && "animate-spin")} />
      {label}
    </button>
  );
  const degraded = snapshot.kind === "some" && snapshot.value.sources.some((source) => source.status !== "healthy");
  return (
    <div className={cx("space-y-1 text-xs", className)}>
      {state.status === "failed" ? (
        <StateNotice
          tone="danger"
          live="assertive"
          title={ui.t(`table.failed.${subject}`)}
          body={ui.t(assetErrorKey(state.error))}
          action={
            <Button data-fusion-btn="secondary" variant="outline" onClick={data.refresh} className="w-full sm:w-auto">
              <RefreshCw aria-hidden="true" className="h-4 w-4" />
              {ui.t("table.retry")}
            </Button>
          }
        />
      ) : state.status === "retained-error" ? (
        <p role="alert" className={TEXT_WARNING}>
          {ui.t("table.retained", { error: ui.t(assetErrorKey(state.error)) })} {refresh(ui.t("table.refresh"))}
        </p>
      ) : null}
      {data.refreshAvailable ? (
        <p role="status" className="flex flex-wrap items-center gap-x-2 text-[#D4D4D4]">
          {ui.t("table.refreshOffer")} {refresh(ui.t("table.refreshOffer.action"))}
        </p>
      ) : null}
      {snapshot.kind === "some" ? (
        <div className={cx("flex flex-wrap items-center gap-x-3 gap-y-1", TEXT_DIM)}>
          {notice ? <span>{notice}</span> : null}
          <span role="status" aria-live="polite" className="empty:hidden">
            {state.status === "refreshing"
              ? ui.t("table.refreshing")
              : state.status === "navigating"
                ? ui.t("table.navigating")
                : null}
          </span>
          {state.status !== "retained-error" ? refresh(ui.t("table.refresh")) : null}
        </div>
      ) : null}
      {degraded ? <p className={TEXT_WARNING}>{ui.t("table.degraded")}</p> : null}
    </div>
  );
}
