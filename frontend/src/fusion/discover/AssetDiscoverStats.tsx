"use client";
import type { AssetDataValue } from "../assets/store";
import type { Ui } from "../shell/context";
import { SecNo } from "../ui/SectionTitle";

/** Section 01 in unified mode. The market count is the Discover snapshot's server total. A collection-wide
 * backing total is not served, so it shows as unavailable rather than a sum of whichever pages are loaded. */
export function AssetDiscoverStats({ ui, data }: { ui: Ui; data: AssetDataValue }) {
  const total = data.snapshot.kind === "some" ? data.snapshot.value.total : undefined;
  return (
    <section data-fusion-split="" className="border-t border-white/[0.08] p-4 sm:p-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-bold">
            <SecNo n={1} />
            {ui.t("discover.vaultTotal")}
          </h2>
          <p className="mt-3 font-mono text-3xl font-black leading-none tracking-tight text-[#9BA19A] sm:text-5xl">
            <span aria-hidden="true">—</span>
          </p>
          <p className="mt-2 max-w-[52ch] text-xs leading-5 text-[#7C827C]">{ui.t("table.stats.vaultTotalUnavailable")}</p>
        </div>
        <dl className="flex gap-6">
          <div>
            <dt className="text-xs text-[#9BA19A]">{ui.t("discover.markets")}</dt>
            <dd className="mt-1 font-mono text-lg font-bold">
              {total === undefined ? data.state.status === "failed" ? (
                <span title={ui.t("load.error")}>—</span>
              ) : (
                <span aria-label={ui.t("table.status.loading")} className="block h-5 w-10 animate-pulse bg-white/10" />
              ) : total.kind === "some" ? ui.f.int(total.value) : (
                <span title={ui.t("table.stats.totalUnknown")}>—</span>
              )}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
