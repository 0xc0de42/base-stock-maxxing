"use client";
import { Clock } from "lucide-react";
import { backing, type IndexState, splitOf, taxActive, taxEnds, toNum } from "../core";
import type { Ctx } from "../shell/context";
import { Chip } from "../ui/Chip";
import { cx } from "../ui/classNames";
import { Panel } from "../ui/Panel";
import { Row } from "../ui/Row";
import { SectionTitle } from "../ui/SectionTitle";
import { SPLIT_COLORS, SplitBar } from "../ui/SplitBar";

export function RevenuePanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, now } = ctx;
  const split = splitOf(index.cfg);
  const ends = taxEnds(index);
  const active = taxActive(index, now);
  const nav = backing(ctx.snap, index).nav;
  const rows: Array<[keyof typeof SPLIT_COLORS, number]> = [
    ["dividends", split.dividends],
    ["lp", split.lp],
    ["acc", split.acc],
    ["ret", split.ret],
    ["creator", split.creator],
  ];
  return (
    <Panel>
      <SectionTitle
        n={3}
        title={ui.t("revenue.title")}
        hint={ui.t("revenue.hint")}
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <Chip>
          {ui.t("chip.tax", {
            buy: ui.f.bps(index.cfg.buyTaxBps),
            sell: ui.f.bps(index.cfg.sellTaxBps),
          })}
        </Chip>
        {ends === 0 ? (
          <Chip tone="muted">{ui.t("revenue.endUnknown")}</Chip>
        ) : active ? (
          <Chip tone="accent">
            <Clock aria-hidden="true" className="h-3 w-3" />
            {ui.t("revenue.endsIn", { time: ui.f.duration(ends - now) })}
          </Chip>
        ) : (
          <Chip tone="muted">{ui.t("revenue.ended")}</Chip>
        )}
      </div>
      <div className="mt-3">
        <SplitBar
          parts={rows.map(([key, bps]) => ({
            bps,
            className: SPLIT_COLORS[key],
          }))}
        />
      </div>
      <dl className="mt-2 grid gap-x-6 text-sm sm:grid-cols-2">
        {rows.map(([key, bps]) => (
          <Row
            key={key}
            label={
              <span className="inline-flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cx("h-2 w-2 rounded-full", SPLIT_COLORS[key])}
                />
                {ui.t(`split.${key}`)}
              </span>
            }
            value={ui.f.bps(bps)}
            valueClass={bps === 0 ? "text-[#9BA19A]" : undefined}
          />
        ))}
      </dl>
      <p className="mt-2 text-xs leading-5 text-[#9BA19A]">
        {ui.t("revenue.commission")}
      </p>
      {index.cfg.dividendBps > 0 ? (
        <p className="mt-1 text-xs leading-5 text-[#9BA19A]">
          {ui.t("revenue.minHold", {
            shares: ui.f.shares(toNum(index.cfg.minimumShareBalance)),
            value: ui.f.usd(toNum(index.cfg.minimumShareBalance) * nav),
          })}
        </p>
      ) : null}
      {index.revenue !== undefined ? (
        <dl className="mt-2 text-sm">
          <Row
            label={ui.t("revenue.lifetime")}
            value={ui.f.usd(toNum(index.revenue))}
          />
        </dl>
      ) : null}
    </Panel>
  );
}
