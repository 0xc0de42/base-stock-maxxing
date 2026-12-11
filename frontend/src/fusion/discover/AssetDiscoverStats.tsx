"use client";
import type { AssetDataValue } from "../assets/store";
import type { Ui } from "../shell/context";
import { SecNo } from "../ui/SectionTitle";

/** Section 01 uses the server's market count, independent of which rows are loaded. */
export function AssetDiscoverStats({ ui, data }: { ui: Ui; data: AssetDataValue }) {
  const total = data.snapshot.kind === "some" ? data.snapshot.value.total : undefined;
  return (
    <section data-fusion-split="" className="flex flex-wrap items-center gap-3 border-t border-white/[0.08] p-4 sm:p-5">
      <h2 className="text-base font-bold">
        <SecNo n={1} />
        {ui.t("discover.markets")}
      </h2>
      <p className="font-mono text-lg font-bold">
        {total === undefined ? data.state.status === "failed" ? (
          <span title={ui.t("load.error")}>—</span>
        ) : (
          <span aria-label={ui.t("table.status.loading")} className="block h-5 w-10 animate-pulse bg-white/10" />
        ) : total.kind === "some" ? ui.f.int(total.value) : (
          <span title={ui.t("table.stats.totalUnknown")}>—</span>
        )}
      </p>
    </section>
  );
}
