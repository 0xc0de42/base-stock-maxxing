import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { Amount as TokenValue } from "../ui/Amount";
import { marketMark } from "./h0";
import type { LiveMarket, LiveSnapshot } from "./types";

export function NestedFusionDisclosure() {
  return (
    <p className="mt-3 text-xs leading-5 text-[#9BA19A]">
      In-kind redemption returns the child Fusion shares held for your position. Redeem those shares separately for
      their backing. Any USDC dividends accrued on the parent vault’s child shares stay in the child’s tracker. The
      parent vault cannot claim them, and parent shareholders receive no direct payout from them.
    </p>
  );
}

function Amount({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0 bg-[#0A0C0B] p-3">
      <dt className="text-xs text-[#9BA19A]">{label}</dt>
      <dd className="mt-1 break-words font-mono text-sm font-bold">{value}</dd>
    </div>
  );
}

export interface H0ActionContext {
  snapshot: LiveSnapshot;
  market: LiveMarket;
}

export function H0MarketDetail({
  snapshot,
  market,
  onBack,
  t,
  renderActions,
}: H0ActionContext & {
  onBack(): void;
  t(key: string): string;
  renderActions?(context: H0ActionContext): ReactNode;
}) {
  const mark = marketMark(snapshot, market);
  const childTokens = new Set(snapshot.markets.map((child) => child.token.address.toLowerCase()));
  const quote = (raw?: bigint | null, places?: number) => (
    <TokenValue raw={raw} token={snapshot.quote} places={places} />
  );
  const shares = (raw?: bigint) => <TokenValue raw={raw} token={market.token} />;
  const panel = "border border-white/[0.08] bg-[#0A0C0B] p-4 sm:p-5";
  const metrics = "mt-4 grid grid-cols-2 gap-px border border-white/[0.06] bg-white/[0.06]";
  return (
    <div className="space-y-4" data-snapshot-block={snapshot.block.number}>
      <button type="button" onClick={onBack} className="flex items-center gap-2 text-sm">
        <ArrowLeft className="h-4 w-4" />
        {t("discover.title")}
      </button>
      <section className={panel}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-2xl font-black">{market.token.symbol}</h2>
            <p>{market.token.name}</p>
            <p className="break-all font-mono text-xs text-[#9BA19A]">{market.token.address}</p>
          </div>
          <div className="text-right">
            <p className="text-xs text-[#9BA19A]">{t("live.poolSpot")}</p>
            <p className="font-mono text-xl font-bold">{quote(mark?.poolPriceQuote)}</p>
          </div>
        </div>
        <dl className={metrics + " sm:grid-cols-4"}>
          <Amount label={t("stat.backing")} value={quote(mark?.backingQuote)} />
          <Amount label={t("stat.nav")} value={quote(mark?.navQuote, 6)} />
          <Amount label={t("live.outstanding")} value={shares(market.outstanding)} />
          <Amount label={t("live.inventory")} value={shares(market.inventory)} />
        </dl>
      </section>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        {renderActions && (
          <div
            key={[snapshot.chainId, snapshot.factory, snapshot.account, market.vault].join(":")}
            className="min-w-0 lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1 lg:row-span-2"
          >
            {renderActions({ snapshot, market })}
          </div>
        )}
        <section className={panel}>
          <h3 className="font-bold">{t("vault.title")}</h3>
          <p className="break-all font-mono text-xs text-[#9BA19A]">{market.vault}</p>
          <ul className="mt-3 divide-y divide-white/[0.06]">
            {market.assets.map((asset, i) => (
              <li key={asset.address} className="flex flex-wrap justify-between gap-3 py-2 text-sm">
                <div>
                  {asset.name}
                  <p className="font-mono">
                    <TokenValue raw={market.collateral[i]} token={asset} />
                  </p>
                </div>
                <span className="font-mono">{quote(mark?.assetValuesQuote[i])}</span>
              </li>
            ))}
          </ul>
          {mark?.basis === "recursive-backing" && (
            <p className="mt-3 text-xs leading-5 text-[#9BA19A]">{t("live.recursiveBacking")}</p>
          )}
          {market.assets.some((asset) => childTokens.has(asset.address.toLowerCase())) && <NestedFusionDisclosure />}
        </section>
        <section className={panel}>
          <h3 className="font-bold">{t("revenue.title")}</h3>
          <dl className={metrics}>
            <Amount label={t("treasury.creator")} value={quote(market.creatorCredit)} />
            <Amount label={t("live.unclaimed")} value={quote(market.unclaimedRevenue)} />
            <Amount label={t("treasury.acc")} value={quote(market.accumulationCash)} />
            <Amount label={t("treasury.ret")} value={quote(market.retirementCash)} />
            <Amount label={t("live.pendingCreator")} value={quote(market.pending.creator)} />
            <Amount label={t("live.pendingAccumulation")} value={quote(market.pending.accumulation)} />
            <Amount label={t("live.pendingRetirement")} value={quote(market.pending.retirement)} />
            <Amount label={t("live.yourShares")} value={shares(market.userShares)} />
          </dl>
        </section>
      </div>
    </div>
  );
}
