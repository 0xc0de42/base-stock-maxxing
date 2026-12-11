"use client";
import { RefreshCw } from "lucide-react";
import { assertNever, type AssetSourceHealth } from "@fusion/catalog-contracts";
import type { AssetClientError } from "../assets/client";
import type { AssetDataValue } from "../assets/store";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { TEXT_DANGER, TEXT_DIM, TEXT_MUTED, TEXT_WARNING } from "../ui/tokens";
import { assetTime } from "./cells";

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

function healthLine(ui: Ui, health: AssetSourceHealth): string {
  return [
    ui.t(`table.source.${health.source}`),
    ui.t(`table.health.${health.status}`),
    ...(health.reason.kind === "some" ? [ui.t(`table.healthReason.${health.reason.value}`)] : []),
    ui.t(`table.enumeration.${health.enumeration}`),
    ...(health.fetchedAtMs.kind === "some" ? [ui.t("table.health.fetched", { time: assetTime(ui, health.fetchedAtMs.value) })] : []),
    ...(health.refresh === "refreshing" ? [ui.t("table.health.refreshing")] : []),
  ].join(" · ");
}

/** Snapshot-level read state and source coverage. Rows qualify their own metrics; this qualifies membership. */
export function AssetDataStatus({ ui, data, className }: { ui: Ui; data: AssetDataValue; className?: string }) {
  const { state, snapshot } = data;
  const refresh = (label: string) => (
    <button type="button" onClick={data.refresh} disabled={state.status === "refreshing" || state.status === "loading"}
      className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-white disabled:opacity-50">
      <RefreshCw aria-hidden="true" className={cx("h-3 w-3", state.status === "refreshing" && "animate-spin")} />
      {label}
    </button>
  );
  const sources = snapshot.kind === "some" ? snapshot.value.sources : [];
  const degraded = (source: AssetSourceHealth) => source.status !== "healthy" || source.enumeration !== "complete";
  return (
    <div className={cx("space-y-1 text-xs", className)}>
      {state.status === "failed" ? (
        <p role="alert" className={TEXT_DANGER}>
          {ui.t(assetErrorKey(state.error))}{" "}{refresh(ui.t("table.retry"))}
        </p>
      ) : state.status === "retained-error" ? (
        <p role="alert" className={TEXT_WARNING}>
          {ui.t("table.retained", { error: ui.t(assetErrorKey(state.error)) })}{" "}{refresh(ui.t("table.refresh"))}
        </p>
      ) : null}
      {state.status === "failed" && state.error.code === "ASSETS_UNAVAILABLE" ? (
        <ul className={TEXT_MUTED}>{state.error.sources.map(source => <li key={source.source}>{healthLine(ui, source)}</li>)}</ul>
      ) : null}
      {data.refreshAvailable ? (
        <p role="status" className="flex flex-wrap items-center gap-x-2 text-[#D4D4D4]">
          {ui.t("table.refreshOffer")}{" "}{refresh(ui.t("table.refreshOffer.action"))}
        </p>
      ) : null}
      {snapshot.kind === "some" ? (
        <div className={cx("flex flex-wrap items-center gap-x-3 gap-y-1", TEXT_DIM)}>
          <span role="status" aria-live="polite">
            {state.status === "refreshing" ? ui.t("table.refreshing") : state.status === "navigating" ? ui.t("table.navigating")
              : ui.t("table.snapshot", { time: assetTime(ui, snapshot.value.createdAtMs) })}
          </span>
          {state.status !== "retained-error" ? refresh(ui.t("table.refresh")) : null}
        </div>
      ) : null}
      {sources.length ? (
        <ul aria-label={ui.t("table.sourcesLabel")} className={TEXT_DIM}>
          {sources.map(source => <li key={source.source} className={degraded(source) ? TEXT_WARNING : undefined}>{healthLine(ui, source)}</li>)}
        </ul>
      ) : null}
    </div>
  );
}
