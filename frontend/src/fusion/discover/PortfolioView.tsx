"use client";
import { useState } from "react";
import {
  ArrowRightLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Gift,
  Layers,
  Plus,
  Sparkles,
  Wallet,
} from "lucide-react";
import { backing, type IndexState, low, poolPrice, same, shortAddress, toNum } from "../core";
import { readActivity, type SavedTransaction } from "../live/activity";
import { validHostAddress } from "../live/hostReads";
import type { Ctx } from "../shell/context";
import { dateLabel } from "../shell/format";
import { indexName } from "../shell/labels";
import { txBusy, txLabel, useTx } from "../shell/tx";
import { ActionRow } from "../ui/ActionRow";
import { Amount } from "../ui/Amount";
import { Button, TxButton } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { cx } from "../ui/classNames";
import { Panel } from "../ui/Panel";
import { SectionTitle } from "../ui/SectionTitle";
import { StatBox } from "../ui/StatBox";
import { TickerMark } from "../ui/TickerMark";
import { ACCENT_TEXT, QUIET_BTN, R_PANEL } from "../ui/tokens";

function confirmedShare(tx: SavedTransaction) {
  if (tx.kind !== "create" || !tx.tracked || tx.status !== "confirmed"
    || !Number.isSafeInteger(tx.block) || (tx.block ?? 0) <= 0) return;
  return tx.marketToken && validHostAddress(tx.marketToken) ? tx.marketToken : undefined;
}

function DividendRow({
  ctx,
  index,
  amount,
  held,
  mask,
}: {
  ctx: Ctx;
  index: IndexState;
  amount: bigint;
  held: bigint;
  mask: (text: string) => string;
}) {
  const { ui, snap } = ctx;
  const tx = useTx(ctx);
  const eligible = held >= index.cfg.minimumShareBalance && held > 0n;
  const label = ui.t("portfolio.claim");
  return (
    <ActionRow
      title={indexName(ui, index)}
      status={
        <Chip tone={eligible ? "accent" : "muted"}>
          {eligible
            ? ui.t("portfolio.eligible")
            : ui.t("portfolio.needMore", {
                n: ui.f.shares(toNum(index.cfg.minimumShareBalance - held)),
              })}
        </Chip>
      }
      detail={mask(
        ui.t("portfolio.claimable", { value: ui.f.usd(toNum(amount)) }),
      )}
    >
      {snap.dividendsLive ? (
        <TxButton
          data-fusion-btn="secondary"
          state={tx.state}
          idleLabel={label}
          size="sm"
          variant="outline"
          className="h-auto min-h-[36px] w-full whitespace-normal py-1.5"
          disabled={amount === 0n || txBusy(tx.state)}
          onClick={() =>
            tx.run((step) => ctx.backend.claim(index, step), "toast.claimed")
          }
        >
          {txLabel(ui, tx.state, label)}
        </TxButton>
      ) : (
        <p className="text-xs text-[#9BA19A]">{ui.t("err.claimUnavailable")}</p>
      )}
    </ActionRow>
  );
}

/** `positionSource`: "snapshot" lists positions from the aggregate market snapshot; "per-market" (unified
 * mode) has wallet balances only, because positions are read when a market is opened, never by scanning all. */
export function PortfolioView({ ctx, embedded, positionSource = "snapshot", walletActionsDisabled = false }: { ctx: Ctx; embedded?: boolean; positionSource?: "snapshot" | "per-market"; walletActionsDisabled?: boolean }) {
  const { ui, snap, wallet } = ctx;
  const [hidden, setHidden] = useState(false);
  const mask = (text: string) => (hidden ? "••••" : text);
  if (snap.live && wallet.isWrongNetwork) return <Panel><Button disabled={walletActionsDisabled} onClick={ctx.switchNetwork}>{ui.t("wallet.switch")}</Button></Panel>;
  if (snap.live?.account) {
    const live = snap.live;
    const held = live.markets.filter(market => (market.userShares ?? 0n) > 0n);
    const activity = [...new Set(live.activityKeys)]
      .flatMap(key => readActivity(key).map(tx => ({ key, tx })))
      .sort((a, b) => b.tx.at - a.tx.at);
    const ownAccount = wallet.isConnected && same(wallet.address, live.account);
    return <section className="space-y-4 border-t border-white/[0.08] p-4">
      <h2 className="text-lg font-black">{ui.t("portfolio.title")} · {shortAddress(snap.live.account)}</h2>
      <div className="grid grid-cols-2 gap-2">
        <StatBox label={live.quote.symbol} value={<Amount raw={live.quoteBalance} token={live.quote} />} />
        <StatBox label="Gas" value={<Amount raw={live.nativeBalance} token={{ decimals: 18, symbol: "ETH" }} />} />
      </div>
      <h3 className="font-bold">{ui.t("portfolio.positions")}</h3>
      {positionSource === "per-market" ?<p className="text-sm leading-6 text-[#9BA19A]">{ui.t("portfolio.positionsOnDemand")}</p> : held.length ? held.map(m =>
        <button type="button" className="block text-left hover:underline" key={m.vault} onClick={() => ctx.open(m.token.address)}><Amount raw={m.userShares} token={m.token} /></button>) : live.warnings.length ? null : <p>{ui.t("portfolio.empty")}</p>}
      {live.warnings.length > 0 && <p role="status">{ui.t("live.partialMarkets")}</p>}
      <h3 className="font-bold">{ui.t("portfolio.activity")}</h3>
      {activity.length ? activity.map(({ key, tx }) => {
        const share = ownAccount && confirmedShare(tx);
        return <p key={key + tx.hash} className="break-all">
          {tx.kind} · {tx.hash} · {tx.status}
          {share && <button type="button" className={cx(QUIET_BTN, ACCENT_TEXT, "hover:underline")} onClick={() => {
            // Recovery in another tab may have invalidated this row since render.
            const current = readActivity(key).find(row => row.hash === tx.hash);
            if (current && current.block === tx.block && confirmedShare(current) === share)
              ctx.open(share, { chainId: live.chainId, address: share });
          }}>{ui.t("create.openIndex")}</button>}
          {tx.replacedHash && <span className="block text-xs">{ui.t("live.originalHash")} {tx.replacedHash}</span>}
        </p>;
      }) : <p>{ui.t("live.noActivity")}</p>}
    </section>;
  }
  if (!wallet.isConnected || !snap.user) {
    return (
      <div
        className={
          embedded
            ? "flex flex-col items-start gap-3 border-t border-white/[0.06] p-4"
            : cx(
                R_PANEL,
                "flex flex-col items-start gap-3 border border-white/[0.08] bg-[#0A0C0B] p-4",
              )
        }
      >
        <Wallet aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
        <h2 className="text-lg font-black">{ui.t("portfolio.guestTitle")}</h2>
        <p className="text-sm leading-6 text-[#9BA19A]">
          {ui.t("portfolio.guestBody")}
        </p>
        <Button data-fusion-btn="primary" disabled={walletActionsDisabled} onClick={ctx.connect}>
          {ui.t("holdings.connect")}
        </Button>
      </div>
    );
  }
  const user = snap.user;
  const positions = snap.indexes
    .map((index) => {
      const shares = user.shares[low(index.token)] ?? 0n;
      const nav = backing(snap, index).nav;
      return {
        index,
        shares,
        navValue: toNum(shares) * nav,
        poolValue: toNum(shares) * poolPrice(index),
      };
    })
    .filter((row) => row.shares > 0n)
    .sort((a, b) => b.navValue - a.navValue);
  const total = positions.reduce((sum, row) => sum + row.navValue, 0);
  const poolTotal = positions.reduce((sum, row) => sum + row.poolValue, 0);
  const claimable = snap.indexes.reduce(
    (sum, index) => sum + (user.dividends[low(index.token)] ?? 0n),
    0n,
  );
  const dividendRows = snap.indexes.filter(
    (index) =>
      index.cfg.dividendBps > 0 &&
      ((user.shares[low(index.token)] ?? 0n) > 0n ||
        (user.dividends[low(index.token)] ?? 0n) > 0n),
  );
  const kindIcon = {
    mint: Layers,
    redeem: ArrowRightLeft,
    buy: Plus,
    sell: ArrowRightLeft,
    claim: Gift,
    create: Sparkles,
  };
  return (
    <div className={embedded ? "space-y-3" : "space-y-4"}>
      <div
        className={cx(
          "flex items-center justify-between gap-2",
          embedded && "px-4",
        )}
      >
        {embedded ? (
          wallet.address ? (
            <span className="flex items-center gap-1.5 font-mono text-xs">
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full bg-[var(--fusion-accent,#D0FF00)]"
              />
              {shortAddress(wallet.address)}
            </span>
          ) : (
            <span />
          )
        ) : (
          <h2 className="text-lg font-black">{ui.t("portfolio.title")}</h2>
        )}
        <Button
          data-fusion-btn="secondary"
          variant="outline"
          size="sm"
          onClick={() => setHidden(!hidden)}
        >
          {hidden ? (
            <Eye aria-hidden="true" className="h-4 w-4" />
          ) : (
            <EyeOff aria-hidden="true" className="h-4 w-4" />
          )}
          {hidden ? ui.t("portfolio.show") : ui.t("portfolio.hide")}
        </Button>
      </div>
      <div
        className={
          embedded
            ? "border-t border-white/[0.06]"
            : cx(R_PANEL, "border border-white/[0.08] bg-[#0A0C0B]")
        }
      >
        <div className="grid grid-cols-2 gap-2 p-4 md:grid-cols-4">
          <StatBox
            label={ui.t("portfolio.total")}
            value={mask(ui.f.usd(total))}
            hint={ui.t("portfolio.totalHint")}
          />
          <StatBox
            label={ui.t("portfolio.poolTotal")}
            value={mask(ui.f.usd(poolTotal))}
            hint={
              total > 0
                ? ui.t("chip.premium", {
                    value: ui.f.pct(poolTotal / total - 1),
                  })
                : undefined
            }
          />
          <StatBox
            label={ui.t("portfolio.cash")}
            value={mask(ui.f.usd(toNum(user.usd)))}
          />
          <StatBox
            label={ui.t("portfolio.dividends")}
            value={mask(ui.f.usd(toNum(claimable)))}
            hint={ui.t("portfolio.dividendsHint")}
          />
        </div>
        <section data-fusion-split="" className="border-t border-white/[0.08] p-4">
          <SectionTitle
            n={embedded ? undefined : 1}
            title={ui.t("portfolio.positions")}
            hint={ui.t("portfolio.positionsHint")}
          />
          {positions.length === 0 ? (
            <p className="mt-3 text-sm text-[#9BA19A]">
              {ui.t("portfolio.empty")}
            </p>
          ) : null}
          <ul className="mt-2 divide-y divide-white/10">
            {positions.map((row) => (
              <li key={row.index.token}>
                <button
                  type="button"
                  onClick={() => ctx.open(row.index.token)}
                  className="flex w-full items-center gap-3 py-3 text-left hover:bg-white/[0.03]"
                >
                  <TickerMark symbol={row.index.symbol} />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-sm font-bold">
                      {indexName(ui, row.index)}
                    </span>
                    <span className="block font-mono text-xs text-[#9BA19A]">
                      {mask(
                        `${ui.f.shares(toNum(row.shares))} ${row.index.symbol}`,
                      )}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block font-mono text-sm font-semibold">
                      {mask(ui.f.usd(row.navValue))}
                    </span>
                    <span className="block font-mono text-xs text-[#9BA19A]">
                      {total > 0 ? ui.f.pct(row.navValue / total, false) : "—"}
                    </span>
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-[#9BA19A]"
                  />
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section data-fusion-split="" className="border-t border-white/[0.08] p-4">
          <SectionTitle
            n={embedded ? undefined : 2}
            title={ui.t("portfolio.dividendsTitle")}
            hint={ui.t("portfolio.dividendsBody")}
            right={
              <Gift aria-hidden="true" className="h-5 w-5 text-[#F0B90B]" />
            }
          />
          {dividendRows.length === 0 ? (
            <p className="mt-3 text-sm text-[#9BA19A]">
              {ui.t("portfolio.noDividends")}
            </p>
          ) : null}
          <div className="divide-y divide-white/10">
            {dividendRows.map((index) => (
              <DividendRow
                key={index.token}
                ctx={ctx}
                index={index}
                amount={user.dividends[low(index.token)] ?? 0n}
                held={user.shares[low(index.token)] ?? 0n}
                mask={mask}
              />
            ))}
          </div>
        </section>
        <section data-fusion-split="" className="border-t border-white/[0.08] p-4">
          <SectionTitle
            n={embedded ? undefined : 3}
            title={ui.t("portfolio.activity")}
          />
          {user.activity.length === 0 ? (
            <p className="mt-3 text-sm text-[#9BA19A]">
              {ui.t("portfolio.noActivity")}
            </p>
          ) : null}
          <ul className="mt-2 divide-y divide-white/10">
            {user.activity.slice(0, 8).map((item, i) => {
              const Icon = kindIcon[item.kind];
              const index = snap.indexes.find((row) =>
                same(row.token, item.token),
              );
              return (
                <li key={i} className="flex items-center gap-3 py-2 text-sm">
                  <Icon
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-[#9BA19A]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-semibold">
                      {ui.t(`activity.${item.kind}`, {
                        ticker: index?.symbol ?? "",
                      })}
                    </span>
                    <span className="block font-mono text-[11px] text-[#9BA19A]">
                      {dateLabel(item.at)}
                    </span>
                  </span>
                  <span className="shrink-0 text-right font-mono text-xs">
                    {item.shares > 0n ? (
                      <span className="block">
                        {mask(
                          `${ui.f.shares(toNum(item.shares))} ${index?.symbol ?? ""}`,
                        )}
                      </span>
                    ) : null}
                    {item.usd > 0n ? (
                      <span className="block text-[#9BA19A]">
                        {mask(ui.f.usd(toNum(item.usd)))}
                      </span>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </div>
  );
}

