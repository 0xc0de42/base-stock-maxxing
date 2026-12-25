"use client";
import { Wallet } from "lucide-react";
import { same, shortAddress } from "../core";
import { readActivity, type SavedTransaction } from "../live/activity";
import { validHostAddress } from "../live/hostReads";
import type { Ctx } from "../shell/context";
import { Amount } from "../ui/Amount";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { Panel } from "../ui/Panel";
import { StatBox } from "../ui/StatBox";
import { ACCENT_TEXT, QUIET_BTN, R_PANEL } from "../ui/tokens";

function confirmedShare(tx: SavedTransaction) {
  if (
    tx.kind !== "create" ||
    !tx.tracked ||
    tx.status !== "confirmed" ||
    !Number.isSafeInteger(tx.block) ||
    (tx.block ?? 0) <= 0
  )
    return;
  return tx.marketToken && validHostAddress(tx.marketToken) ? tx.marketToken : undefined;
}

/** Wallet balances and activity. A position is read when its market is opened, never by scanning every market. */
export function PortfolioView({ ctx, embedded }: { ctx: Ctx; embedded?: boolean }) {
  const { ui, snap, wallet } = ctx;
  if (snap.live && wallet.isWrongNetwork)
    return (
      <Panel>
        <Button onClick={ctx.switchNetwork}>{ui.t("wallet.switch")}</Button>
      </Panel>
    );
  if (snap.live?.account) {
    const live = snap.live;
    const activity = [...new Set(live.activityKeys)]
      .flatMap((key) => readActivity(key).map((tx) => ({ key, tx })))
      .sort((a, b) => b.tx.at - a.tx.at);
    const ownAccount = wallet.isConnected && same(wallet.address, live.account);
    return (
      <section className="space-y-4 border-t border-white/[0.08] p-4">
        <h2 className="text-lg font-black">
          {ui.t("portfolio.title")} · {shortAddress(snap.live.account)}
        </h2>
        <div className="grid grid-cols-2 gap-2">
          <StatBox label={live.quote.symbol} value={<Amount raw={live.quoteBalance} token={live.quote} />} />
          <StatBox label="Gas" value={<Amount raw={live.nativeBalance} token={{ decimals: 18, symbol: "ETH" }} />} />
        </div>
        <h3 className="font-bold">{ui.t("portfolio.positions")}</h3>
        <p className="text-sm leading-6 text-[#9BA19A]">{ui.t("portfolio.positionsOnDemand")}</p>
        {live.warnings.length > 0 && <p role="status">{ui.t("live.partialMarkets")}</p>}
        <h3 className="font-bold">{ui.t("portfolio.activity")}</h3>
        {activity.length ? (
          activity.map(({ key, tx }) => {
            const share = ownAccount && confirmedShare(tx);
            return (
              <p key={key + tx.hash} className="break-all">
                {tx.kind} · {tx.hash} · {tx.status}
                {share && (
                  <button
                    type="button"
                    className={cx(QUIET_BTN, ACCENT_TEXT, "hover:underline")}
                    onClick={() => {
                      // Recovery in another tab may have invalidated this row since render.
                      const current = readActivity(key).find((row) => row.hash === tx.hash);
                      if (current && current.block === tx.block && confirmedShare(current) === share)
                        ctx.open(share, { chainId: live.chainId, address: share });
                    }}
                  >
                    {ui.t("create.openIndex")}
                  </button>
                )}
                {tx.replacedHash && (
                  <span className="block text-xs">
                    {ui.t("live.originalHash")} {tx.replacedHash}
                  </span>
                )}
              </p>
            );
          })
        ) : (
          <p>{ui.t("live.noActivity")}</p>
        )}
      </section>
    );
  }
  return (
    <div
      className={
        embedded
          ? "flex flex-col items-start gap-3 border-t border-white/[0.06] p-4"
          : cx(R_PANEL, "flex flex-col items-start gap-3 border border-white/[0.08] bg-[#0A0C0B] p-4")
      }
    >
      <Wallet aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
      <h2 className="text-lg font-black">{ui.t("portfolio.guestTitle")}</h2>
      <p className="text-sm leading-6 text-[#9BA19A]">{ui.t("portfolio.guestBody")}</p>
      <Button data-fusion-btn="primary" onClick={ctx.connect}>
        {ui.t("holdings.connect")}
      </Button>
    </div>
  );
}
