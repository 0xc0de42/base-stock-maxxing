"use client";
import type { AssetDataValue } from "../assets/store";
import type { DiscoverTotalsRead } from "../assets/useDiscoverTotals";
import type { Address } from "../core";
import type { Ui } from "../shell/context";
import { VaultTotals } from "./VaultTotals";

/** Section 01 from the server's totals, which cover every market and not only the loaded rows. */
export function AssetDiscoverStats({
  ui,
  data,
  read,
  onOpen,
}: {
  ui: Ui;
  data: AssetDataValue;
  read: DiscoverTotalsRead;
  onOpen?: (token: Address) => void;
}) {
  const count = data.snapshot.kind === "some" ? data.snapshot.value.total : undefined;
  const missing = (key: string) => <span title={ui.t(key)}>—</span>;
  const loading = (size: string) => (
    <span aria-label={ui.t("table.status.loading")} className={`block animate-pulse bg-white/10 ${size}`} />
  );
  const markets =
    count?.kind === "some"
      ? ui.f.int(count.value)
      : count || data.state.status === "failed"
        ? missing(count ? "table.stats.totalUnknown" : "load.error")
        : loading("h-7 w-10");
  if (read.status === "loading")
    return <VaultTotals ui={ui} total={loading("h-[30px] w-56 sm:h-12 sm:w-80")} markets={markets} shares="loading" />;
  const totals = read.status === "ready" ? read.totals : undefined;
  if (totals?.backing.kind !== "some")
    return <VaultTotals ui={ui} total={missing("discover.vaultTotalUnknown")} markets={markets} shares={[]} />;
  const { amount, complete, stale } = totals.backing.value;
  const sum = Number(amount);
  const shares =
    sum > 0
      ? totals.top.map((market) => ({
          token: market.address as Address,
          symbol: market.symbol,
          share: Number(market.backing) / sum,
        }))
      : [];
  const volume = totals.volume24h.kind === "some" ? totals.volume24h.value : undefined;
  return (
    <VaultTotals
      ui={ui}
      markets={markets}
      shares={shares}
      onOpen={onOpen}
      total={
        <span title={stale ? ui.t("table.pricesOutdated") : undefined}>
          {ui.f.total(sum)} {totals.currency}
        </span>
      }
      volume={
        volume && (
          <span title={volume.complete ? undefined : ui.t("discover.volumePartial")}>
            {ui.f.big(Number(volume.amount))} {totals.currency}
          </span>
        )
      }
      rest={totals.more > 0 ? Math.max(0, 1 - shares.reduce((part, market) => part + market.share, 0)) : 0}
      note={complete ? undefined : ui.t("discover.vaultTotalPartial")}
    />
  );
}
