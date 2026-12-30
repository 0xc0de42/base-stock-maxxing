"use client";
import type { AssetRow } from "@fusion/catalog-contracts";
import type { AssetDeploymentScope } from "../assets/views";
import { usePortfolioAssets } from "../assets/useAssetData";
import { metricCell, rowAddress, rowImage, shortAddress } from "../assetTable/cells";
import { MetricValue } from "../assetTable/MetricValue";
import type { Ui } from "../shell/context";
import { AddressText } from "../ui/AddressText";
import { TokenAvatar } from "../ui/TokenAvatar";

/** The basket's assets, largest first, with their part of its spot value. Counted as on the market's page: without the
 * USDC kept from fees, and unknown while any asset has no price. */
function shares(row: AssetRow) {
  const basket = row.extension.kind === "fusion" ? row.extension.basket : undefined;
  const assets = (basket?.holdings ?? []).filter((holding) => holding.kind !== "cash");
  const values = assets.map(({ valueUsdc }) => (valueUsdc.kind === "some" ? Number(valueUsdc.value) : undefined));
  const priced = values.every((value) => value !== undefined);
  const total = priced ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : 0;
  return assets
    .map((holding, i) => ({ address: holding.address, share: total > 0 ? (values[i] ?? 0) / total : undefined }))
    .sort((a, b) => (b.share ?? 0) - (a.share ?? 0));
}

/** What a market holds, shown under its row. The basket comes with the row, so it is there at once; names and images
 * follow from the lookup that the market's own page starts with. */
export function MarketRowDetail({
  ui,
  row,
  deployment,
  closing,
}: {
  ui: Ui;
  row: AssetRow;
  deployment: AssetDeploymentScope;
  closing: boolean;
}) {
  const assets = usePortfolioAssets(deployment, undefined, row);
  const holdings = shares(row);
  const volume = metricCell(ui, row, "volume24h");
  const change = metricCell(ui, row, "return24h");
  return (
    <div data-fusion-reveal={closing ? "close" : "open"} aria-hidden={closing || undefined}>
      <div>
        <div className="flex items-end justify-between gap-8 pb-1 pt-3">
          {holdings.length ? (
            <ul aria-label={ui.t("discover.inside")} className="flex min-w-0 flex-wrap gap-x-5 gap-y-2">
              {holdings.map(({ address, share }) => {
                const asset = assets.rows.get(address.toLowerCase());
                const image = asset && rowImage(asset);
                const symbol = asset?.metadata.symbol ?? shortAddress(address);
                return (
                  <li key={address} title={asset?.metadata.name} className="flex items-center gap-2">
                    <TokenAvatar
                      seed={address}
                      symbol={symbol}
                      size="xs"
                      src={image?.kind === "some" ? image.value : undefined}
                      pending={assets.pending}
                    />
                    <span>
                      <span className="block font-mono text-sm font-bold leading-tight">
                        {share === undefined ? "—" : `${(share * 100).toFixed(1)}%`}
                      </span>
                      <span className="block text-xs leading-tight text-muted">{symbol}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs text-muted">{ui.t("discover.insideUnknown")}</p>
          )}
          <dl className="flex shrink-0 gap-6 text-right">
            {change.kind === "value" ? (
              <div>
                <dt className="text-xs text-muted">{ui.t("table.col.return24h")}</dt>
                <dd className="text-sm font-bold">
                  <MetricValue ui={ui} cell={change} />
                </dd>
              </div>
            ) : null}
            {volume.kind === "value" ? (
              <div>
                <dt className="text-xs text-muted">{ui.t("discover.volume")}</dt>
                <dd className="text-sm font-bold">
                  <MetricValue ui={ui} cell={volume} />
                </dd>
              </div>
            ) : null}
            <div>
              <dt className="text-xs text-muted">{ui.t("discover.contract")}</dt>
              {/* Above the row's own button, so the address can be copied without opening the market. */}
              <dd className="relative z-[3] -my-1">
                <AddressText address={rowAddress(row)} />
              </dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  );
}
