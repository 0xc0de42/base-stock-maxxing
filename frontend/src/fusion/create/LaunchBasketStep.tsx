"use client";
import { low, MAX_ASSETS } from "../core";
import { assetName } from "../shell/labels";
import { SHADES } from "../ui/tokens";
import { AssetPicker } from "./AssetPicker";
import { FillSplit } from "./FillSplit";
import { NestedFusionDisclosure } from "./NestedFusionDisclosure";
import { Section } from "./Section";

import { useCreateFlow, type PickerControls } from "./useCreateFlow";
export function LaunchBasketStep({
  flow,
  controls,
  title,
}: {
  flow: ReturnType<typeof useCreateFlow>;
  controls: PickerControls;
  title?: string;
}) {
  const {
    ui,
    feeVault,
    form,
    snap,
    pickValues,
    selectedRows,
    full,
    togglePick,
    settlementBlocked,
    hasFusionPick,
    basketEligibility,
    setEligibilityRefresh,
    setPickValues,
    locked,
    setLocked,
  } = flow;
  const { picker, pickScope, setPickScope, query, setQuery } = controls;
  const pickRows = form.picks.map((item, i) => ({
    id: low(item.asset),
    label: assetName(ui, snap.assets[low(item.asset)]),
    swatch: SHADES[i % SHADES.length],
  }));

  return (
    <>
      <Section>
        <div id="launch-assets">
          <p className="mb-3 text-xs text-[#9BA19A]">{ui.t("table.picker.sourcesNote")}</p>
          <AssetPicker
            ui={ui}
            data={picker.data}
            queryKey={picker.queryKey}
            lookupQuery={picker.lookupQuery}
            pickScope={pickScope}
            setPickScope={setPickScope}
            query={query}
            setQuery={setQuery}
            sort={picker.sort}
            setSort={picker.setSort}
            selected={selectedRows}
            picks={form.picks.length}
            max={MAX_ASSETS}
            attention={false}
            full={full}
            toggle={togglePick}
            blocked={settlementBlocked}
            title={title}
          />
          {hasFusionPick && <NestedFusionDisclosure />}
          {form.picks.length > 0 && (
            <ul className="mt-3 space-y-2 text-sm" aria-live="polite" aria-label={ui.t("launch.route.label")}>
              {form.picks.map(({ asset }) => {
                const result = basketEligibility[low(asset)];
                const symbol = snap.assets[low(asset)]?.symbol ?? asset;
                // A usable asset needs no visible line; assistive technology still hears that its check passed.
                if (result?.status === "available")
                  return (
                    <li key={asset} className="sr-only">
                      {symbol}: {ui.t("launch.route.available")}
                    </li>
                  );
                if (result?.status !== "unavailable" && result?.status !== "error")
                  return (
                    <li key={asset} className="text-[#9BA19A]">
                      {ui.t("launch.route.checking", { symbol })}
                    </li>
                  );
                return (
                  <li key={asset} className="text-amber-300">
                    <strong>{symbol}</strong>
                    {": "}
                    {result.status === "unavailable" ? result.reason : ui.t("launch.route.retry")}
                  </li>
                );
              })}
            </ul>
          )}
          {form.picks.some(({ asset }) =>
            ["unavailable", "error"].includes(basketEligibility[low(asset)]?.status ?? ""),
          ) && (
            <button
              type="button"
              onClick={() => setEligibilityRefresh((value) => value + 1)}
              className="mt-2 text-sm underline"
            >
              {ui.t("launch.route.refresh")}
            </button>
          )}
        </div>
      </Section>
      {form.picks.length ? (
        <div
          style={{
            animation: "h-rise .35s cubic-bezier(.2,.8,.2,1) both",
          }}
        >
          <Section>
            <div id="launch-weights">
              <div className="flex items-start gap-2">
                <h3 className="text-base font-bold leading-snug">
                  {ui.t(feeVault ? "vaultLaunch.composition" : "launch.sec.weights")}
                </h3>
              </div>
              <p className="mt-1 text-xs leading-5 text-[#9BA19A]">{ui.t("launch.weights.hint")}</p>
              <FillSplit
                ui={ui}
                rows={pickRows}
                values={pickValues}
                onChange={setPickValues}
                mustFill
                fillerLabel={ui.t("launch.weights.unassigned")}
                fillerHint={ui.t("launch.weights.fillerHint")}
                locked={locked}
                onToggleLock={(id) =>
                  setLocked((prev) => {
                    const next = new Set(prev);
                    if (!next.delete(id)) next.add(id);
                    return next;
                  })
                }
                onRemove={(id) => {
                  const pick = form.picks.find((item) => low(item.asset) === id);
                  if (pick) togglePick(pick.asset);
                }}
              />
            </div>
          </Section>
        </div>
      ) : null}
    </>
  );
}
