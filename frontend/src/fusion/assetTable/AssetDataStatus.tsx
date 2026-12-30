"use client";
import { RefreshCw } from "lucide-react";
import { assertNever } from "@fusion/catalog-contracts";
import type { AssetClientError } from "../assets/client";
import type { AssetDataValue } from "../assets/store";
import type { Ui } from "../shell/context";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { StateNotice } from "../ui/StateNotice";
import { TEXT_WARNING } from "../ui/tokens";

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

/** Read state of a table: a failure with retry or an offered update. Lists check for updates by themselves, so there is
 * nothing to show while all is well. Rows mark their own outdated prices; a source outage is one line because it affects
 * what the list can show. */
export function AssetDataStatus({
  ui,
  data,
  subject,
  className,
}: {
  ui: Ui;
  data: AssetDataValue;
  subject: "markets" | "assets";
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
  const progress =
    state.status === "refreshing" ? "table.refreshing" : state.status === "navigating" ? "table.navigating" : undefined;
  const quiet = state.status !== "failed" && state.status !== "retained-error" && !data.refreshAvailable && !degraded;
  return (
    <div className={quiet ? "sr-only" : cx("space-y-1 text-xs", className)}>
      <span role="status">{progress ? ui.t(progress) : null}</span>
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
        <p role="status" className="flex flex-wrap items-center gap-x-2 text-soft">
          {ui.t("table.refreshOffer")} {refresh(ui.t("table.refreshOffer.action"))}
        </p>
      ) : null}
      {degraded ? <p className={TEXT_WARNING}>{ui.t("table.degraded")}</p> : null}
    </div>
  );
}
