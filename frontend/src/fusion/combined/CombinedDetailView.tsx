"use client";
import type { ReactNode } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import type { Option } from "@fusion/catalog-contracts";
import { Button } from "../ui/Button";
import { bpsText } from "../create/bps";
import type { Address } from "../core";
import type { Ctx, Ui } from "../shell/context";
import { StateNotice } from "../ui/StateNotice";
import { DETAIL_PANEL, DetailActionPanel } from "./DetailActionPanel";
import { tokenText } from "./ReviewStep";
import type { CombinedDetail, CombinedHolding, CombinedPort, TokenAmount, Valuation } from "./types";

function ValuationText({ ui, value, className }: { ui: Ui; value: Valuation; className?: string }) {
  if (value.kind === "unavailable")
    return (
      <span className={className} title={value.reason}>
        —<span className="block text-xs font-normal text-[#7C827C]">{value.reason}</span>
      </span>
    );
  return (
    <span className={className}>
      {ui.f.usd(value.usd)}
      {value.kind === "partial" ? (
        <span className="block text-xs font-normal text-[#F0B90B]">
          {ui.t("combined.detail.partial", { missing: value.missing.join(", ") })}
        </span>
      ) : null}
    </span>
  );
}

const observed = (ui: Ui, ms: number) => ui.t("combined.detail.observed", { time: new Date(ms).toLocaleTimeString() });

function HoldingRow({ ui, holding }: { ui: Ui; holding: CombinedHolding }) {
  return (
    <li className="flex flex-wrap justify-between gap-3 py-3 text-sm">
      <div className="min-w-0">
        {holding.token.symbol}
        {holding.role === "stock" ? null : (
          <span className="ml-2 text-xs text-[#7C827C]">· {ui.t(`combined.detail.role.${holding.role}`)}</span>
        )}
        <p className="font-mono text-xs text-[#9BA19A]">{tokenText(holding.units)}</p>
      </div>
      <span className="text-right font-mono">
        {holding.value.kind === "some" ? ui.f.usd(holding.value.value) : "—"}
        {holding.weightBps.kind === "some" ? (
          <span className="block text-xs text-[#9BA19A]">{bpsText(holding.weightBps.value)}%</span>
        ) : null}
      </span>
    </li>
  );
}

function MarketCard({ ui, detail }: { ui: Ui; detail: CombinedDetail }) {
  const { market, community, quote } = detail;
  const rows: Array<[string, string]> = [
    [ui.t("combined.detail.tax"), `${bpsText(market.taxBps)}%`],
    [
      ui.t("combined.detail.price"),
      market.price.kind === "some" ? `${market.price.value.value} ${market.price.value.unit}` : "—",
    ],
    [ui.t("combined.detail.volume"), market.volume24hUsd.kind === "some" ? ui.f.usd(market.volume24hUsd.value) : "—"],
  ];
  return (
    <section className={DETAIL_PANEL} aria-labelledby="combined-market-title">
      <h3 id="combined-market-title" className="font-bold">
        {ui.t("combined.detail.market", { community: community.symbol })}
      </h3>
      <p className="mt-1 text-xs leading-5 text-[#9BA19A]">
        {ui.t("combined.detail.marketNote", { community: community.symbol, quote: quote.symbol })}
      </p>
      <dl className="mt-3 divide-y divide-white/[0.06] text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-4 py-2">
            <dt className="text-[#9BA19A]">{label}</dt>
            <dd className="font-mono">{value}</dd>
          </div>
        ))}
      </dl>
      {market.tradeUrl.kind === "some" ? (
        <a
          href={market.tradeUrl.value}
          target="_blank"
          rel="noreferrer"
          className="mt-3 inline-flex items-center gap-2 text-sm underline"
        >
          {ui.t("combined.detail.trade", { community: community.symbol })}
          <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
        </a>
      ) : null}
    </section>
  );
}

function RewardsCard({ ui, detail }: { ui: Ui; detail: CombinedDetail }) {
  const { rewards } = detail;
  const amount = (value: Option<TokenAmount>) => (value.kind === "some" ? tokenText(value.value) : "—");
  return (
    <section className={DETAIL_PANEL} aria-labelledby="combined-rewards-title">
      <h3 id="combined-rewards-title" className="font-bold">
        {ui.t("combined.detail.rewards")}
      </h3>
      <p className="mt-1 text-xs leading-5 text-[#9BA19A]">
        {ui.t("combined.detail.rewardsNote", { quote: detail.quote.symbol, portfolio: detail.portfolio.symbol })}
      </p>
      {rewards.kind === "some" ? (
        <>
          <dl className="mt-3 divide-y divide-white/[0.06] text-sm">
            <div className="flex justify-between gap-4 py-2">
              <dt className="text-[#9BA19A]">{ui.t("combined.detail.rewardsPending")}</dt>
              <dd className="font-mono">{amount(rewards.value.pending)}</dd>
            </div>
            <div className="flex justify-between gap-4 py-2">
              <dt className="text-[#9BA19A]">{ui.t("combined.detail.rewardsCollected")}</dt>
              <dd className="font-mono">{amount(rewards.value.collected)}</dd>
            </div>
          </dl>
          <p className="mt-2 text-xs text-[#7C827C]">{observed(ui, rewards.value.observedAtMs)}</p>
        </>
      ) : (
        <p className="mt-3 text-sm text-[#9BA19A]">{ui.t("combined.detail.rewardsUnavailable")}</p>
      )}
    </section>
  );
}

function Overview({ ui, detail }: { ui: Ui; detail: CombinedDetail }) {
  const stats: Array<[string, ReactNode]> = [
    [ui.t("combined.detail.backing"), <ValuationText key="b" ui={ui} value={detail.totalBacking} />],
    [ui.t("combined.detail.outstanding"), tokenText(detail.outstanding)],
    [
      ui.t("combined.detail.yours"),
      detail.userShares.kind === "some" ? (
        tokenText(detail.userShares.value)
      ) : (
        <span className="font-sans font-normal text-[#9BA19A]">{ui.t("combined.detail.connectToSee")}</span>
      ),
    ],
  ];
  return (
    <section className={DETAIL_PANEL}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#9BA19A]">
            {ui.t("combined.detail.kind")}
            {detail.state === "closed" ? (
              <span className="ml-2 border border-white/20 px-1.5 text-[#F0B90B]">
                {ui.t("combined.detail.closedBadge")}
              </span>
            ) : null}
          </p>
          {/* The skin uppercases headings; a share symbol keeps its exact case (fROBOT is not FROBOT). */}
          <h2 className="text-2xl font-black" style={{ textTransform: "none" }}>
            {detail.portfolio.symbol}
          </h2>
          <p>{detail.portfolio.name}</p>
          <p className="break-all font-mono text-xs text-[#9BA19A]">{detail.portfolio.address}</p>
        </div>
        <div className="w-full sm:w-auto sm:text-right">
          <p className="text-xs text-[#9BA19A]">{ui.t("combined.detail.nav")}</p>
          <ValuationText ui={ui} value={detail.navPerShare} className="font-mono text-xl font-bold" />
        </div>
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-px border border-white/[0.06] bg-white/[0.06] sm:grid-cols-3">
        {stats.map(([label, value]) => (
          <div key={label} className="min-w-0 bg-[#0A0C0B] p-3 last:col-span-2 sm:last:col-span-1">
            <dt className="text-xs text-[#9BA19A]">{label}</dt>
            <dd className="mt-1 break-words font-mono text-sm font-bold">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** Portfolio detail for a combined launch, in the layout of the A3 detail: overview, actions beside holdings,
 * then the linked community market and its rewards. Every value comes from the port's verified read. */
export function CombinedDetailView({
  ctx,
  port,
  portfolio,
  onBack,
}: {
  ctx: Ctx;
  port: CombinedPort;
  portfolio: Address;
  onBack: () => void;
}) {
  const { ui } = ctx;
  const model = port.useDetail(portfolio);
  const back = (
    <button type="button" onClick={onBack} className="flex items-center gap-2 text-sm">
      <ArrowLeft aria-hidden="true" className="h-4 w-4" />
      {ui.t("discover.title")}
    </button>
  );
  if (model.status === "loading")
    return (
      <div className="space-y-4">
        {back}
        <p role="status" className="text-sm text-[#9BA19A]">
          {ui.t("combined.detail.loading")}
        </p>
      </div>
    );
  if (model.status === "unavailable")
    return (
      <StateNotice
        tone="danger"
        live="assertive"
        title={ui.t("combined.detail.unavailableTitle")}
        body={model.reason}
        action={
          <Button variant="outline" onClick={onBack}>
            {ui.t("discover.title")}
          </Button>
        }
      />
    );
  const { detail } = model;
  return (
    <div className="space-y-4" data-combined-detail={detail.state}>
      {back}
      <Overview ui={ui} detail={detail} />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="lg:sticky lg:top-24 lg:col-start-2 lg:row-start-1">
          <DetailActionPanel ctx={ctx} port={port} portfolio={portfolio} detail={detail} />
        </div>
        <div className="space-y-4 lg:col-start-1 lg:row-start-1">
          <section className={DETAIL_PANEL} aria-labelledby="combined-holdings-title">
            <h3 id="combined-holdings-title" className="font-bold">
              {ui.t("combined.detail.holdings")}
            </h3>
            <ul className="mt-3 divide-y divide-white/[0.06]">
              {detail.holdings.map((holding) => (
                <HoldingRow key={holding.token.address} ui={ui} holding={holding} />
              ))}
            </ul>
            <p className="mt-3 text-xs leading-5 text-[#9BA19A]">{ui.t("combined.detail.holdingsNote")}</p>
            <p className="mt-2 text-xs text-[#7C827C]">{observed(ui, detail.observedAtMs)}</p>
          </section>
          <MarketCard ui={ui} detail={detail} />
          <RewardsCard ui={ui} detail={detail} />
        </div>
      </div>
    </div>
  );
}
