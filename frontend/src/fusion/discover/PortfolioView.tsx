"use client";
import { Wallet } from "lucide-react";
import { BASE_CHAIN_ID, BLOCK_EXPLORER_URL } from "../../config/constants";
import { same, shortAddress } from "../core";
import { readActivity, type SavedTransaction } from "../live/activity";
import { validHostAddress } from "../live/hostReads";
import type { Ctx } from "../shell/context";
import { Amount } from "../ui/Amount";
import { Button } from "../ui/Button";
import { cx } from "../ui/classNames";
import { Panel } from "../ui/Panel";
import { StatBox } from "../ui/StatBox";
import { ACCENT_TEXT, QUIET_BTN, R_PANEL, TEXT_DANGER, TEXT_MUTED, TEXT_WARNING } from "../ui/tokens";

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

const KINDS = new Set(["approval", "quickBuy", "create", "deposit", "redeem", "redeemInKind"]);
/** A kind saved by another version keeps its own name. */
const activityKind = (ui: Ctx["ui"], kind: string) => (KINDS.has(kind) ? ui.t(`activity.kind.${kind}`) : kind);
const shortHash = (hash: string) => `${hash.slice(0, 10)}…${hash.slice(-6)}`;
const STATUS_TONE: Record<SavedTransaction["status"], string> = {
  pending: TEXT_WARNING,
  mined: TEXT_WARNING,
  reorged: TEXT_WARNING,
  confirmed: TEXT_MUTED,
  replaced: TEXT_MUTED,
  cancelled: TEXT_MUTED,
  reverted: TEXT_DANGER,
};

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
      <section
        aria-label={`${ui.t("portfolio.title")} · ${shortAddress(snap.live.account)}`}
        className="space-y-5 border-t border-white/[0.08] p-4"
      >
        <div className="grid grid-cols-2 gap-2">
          <StatBox label={live.quote.symbol} value={<Amount raw={live.quoteBalance} token={live.quote} />} />
          <StatBox
            label={ui.t("portfolio.gas")}
            value={<Amount raw={live.nativeBalance} token={{ decimals: 18, symbol: "ETH" }} />}
          />
        </div>
        <p className="text-sm leading-6 text-muted">{ui.t("portfolio.positionsOnDemand")}</p>
        {live.warnings.length > 0 && <p role="status">{ui.t("live.partialMarkets")}</p>}
        <div>
          <h3 className="text-base font-bold">{ui.t("portfolio.activity")}</h3>
          {activity.length ? (
            <ul className="mt-2 divide-y divide-white/[0.06]">
              {activity.map(({ key, tx }) => {
                const share = ownAccount && confirmedShare(tx);
                return (
                  <li key={key + tx.hash} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm">
                    <span className="min-w-[7rem] font-semibold">{activityKind(ui, tx.kind)}</span>
                    <span className={cx("font-mono text-xs", STATUS_TONE[tx.status])}>
                      {ui.t(`activity.status.${tx.status}`)}
                    </span>
                    <span className="font-mono text-xs text-muted">
                      {/* A fork's transactions have no public page. */}
                      {live.chainId === BASE_CHAIN_ID ? (
                        <a
                          href={`${BLOCK_EXPLORER_URL}/tx/${tx.hash}`}
                          target="_blank"
                          rel="noreferrer"
                          title={tx.hash}
                          className="underline underline-offset-4 hover:text-white"
                        >
                          {shortHash(tx.hash)}
                        </a>
                      ) : (
                        <span title={tx.hash}>{shortHash(tx.hash)}</span>
                      )}
                      {tx.replacedHash && (
                        <span title={tx.replacedHash}>
                          {" "}
                          · {ui.t("live.originalHash")} {shortHash(tx.replacedHash)}
                        </span>
                      )}
                    </span>
                    {share && (
                      <button
                        type="button"
                        className={cx(QUIET_BTN, ACCENT_TEXT, "ml-auto hover:underline")}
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
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-muted">{ui.t("live.noActivity")}</p>
          )}
        </div>
      </section>
    );
  }
  return (
    <div
      className={
        embedded
          ? "flex flex-col items-start gap-3 border-t border-white/[0.06] p-4"
          : cx(R_PANEL, "flex flex-col items-start gap-3 border border-white/[0.08] bg-panel p-4")
      }
    >
      <Wallet aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
      <h2 className="text-lg font-black">{ui.t("portfolio.guestTitle")}</h2>
      <p className="text-sm leading-6 text-muted">{ui.t("portfolio.guestBody")}</p>
      <Button data-fusion-btn="primary" onClick={ctx.connect}>
        {ui.t("holdings.connect")}
      </Button>
    </div>
  );
}
