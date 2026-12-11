"use client";
import { useState } from "react";
import { Check, ChevronDown, Clock, RefreshCw } from "lucide-react";
import {
  accumulationPlan,
  type IndexState,
  isUsd,
  low,
  retirementPlan,
  same,
  toNum,
  TWAP_MIN_WINDOW,
  twapState,
} from "../core";
import type { Ctx } from "../shell/context";
import { assetName } from "../shell/labels";
import { txBusy, txLabel, useTx } from "../shell/tx";
import { ActionRow } from "../ui/ActionRow";
import { TxButton, type TxButtonState } from "../ui/Button";
import { Chip } from "../ui/Chip";
import { cx } from "../ui/classNames";
import { StatBox } from "../ui/StatBox";
import { ACCENT_TEXT, R_CTRL } from "../ui/tokens";

export function TreasuryPanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, snap, now, wallet } = ctx;
  const [open, setOpen] = useState(false);
  const txDispatch = useTx(ctx);
  const txObserve = useTx(ctx);
  const txAcc = useTx(ctx);
  const txRet = useTx(ctx);
  const txForward = useTx(ctx);
  const [observing, setObserving] = useState<string>("");
  const acc = accumulationPlan(snap, index);
  const ret = retirementPlan(snap, index);
  const creatorDue = index.creatorCredit + index.pending.creator;
  const ready = wallet.isConnected && !wallet.isWrongNetwork;
  const guard = (fn: () => void) => () =>
    !wallet.isConnected
      ? ctx.connect()
      : wallet.isWrongNetwork
        ? ctx.switchNetwork()
        : fn();
  const priceTargets = [
    ...index.assets.filter((asset) => !isUsd(snap, asset)),
    ...(index.cfg.retirementBps > 0 ? [index.token] : []),
  ];
  const button = (
    state: TxButtonState,
    label: string,
    onClick: () => void,
    disabled: boolean,
  ) => (
    <TxButton
      data-fusion-btn="secondary"
      state={state}
      idleLabel={label}
      size="sm"
      variant="outline"
      className="h-auto min-h-[36px] w-full whitespace-normal py-1.5"
      disabled={ready && (disabled || txBusy(state))}
      onClick={onClick}
    >
      {txLabel(ui, state, label)}
    </TxButton>
  );
  return (
    <div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <StatBox
          label={ui.t("treasury.acc")}
          value={ui.f.usd(toNum(acc.budget))}
          hint={
            index.cfg.accumulationBps > 0
              ? ui.t("treasury.accHint")
              : ui.t("treasury.off")
          }
        />
        <StatBox
          label={ui.t("treasury.ret")}
          value={ui.f.usd(toNum(ret.pot))}
          hint={
            index.cfg.retirementBps > 0
              ? ui.t("treasury.retHint")
              : ui.t("treasury.off")
          }
        />
        <StatBox
          label={ui.t("treasury.waiting")}
          value={
            index.undispatched === null
              ? "—"
              : ui.f.usd(toNum(index.undispatched))
          }
          hint={ui.t("treasury.waitingHint")}
        />
        <StatBox
          label={ui.t("treasury.creator")}
          value={ui.f.usd(toNum(creatorDue))}
          hint={ui.t("treasury.creatorHint")}
        />
      </div>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={cx(
          "mt-3 flex min-h-[44px] w-full items-center justify-between gap-2 border border-white/10 px-3 text-left text-sm font-semibold hover:border-white/25",
          R_CTRL,
        )}
      >
        <span className="flex items-center gap-2">
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
          {ui.t("treasury.actions")}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cx(
            "h-4 w-4 shrink-0 transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {open ? (
        <div className="mt-1 divide-y divide-white/10">
          <ActionRow
            title={ui.t("treasury.dispatch")}
            detail={ui.t("treasury.dispatchDetail")}
          >
            {index.undispatched === null ? (
              <p className="text-xs leading-5 text-[#9BA19A]">
                {ui.t("err.dispatchUnavailable")}
              </p>
            ) : (
              button(
                txDispatch.state,
                ui.t("treasury.dispatchCta"),
                guard(() =>
                  txDispatch.run(
                    (step) => ctx.backend.dispatch(index, step),
                    "toast.dispatched",
                  ),
                ),
                !index.undispatched,
              )
            )}
          </ActionRow>
          <div className="py-3">
            <p className="text-sm font-semibold">{ui.t("treasury.prices")}</p>
            <p className="mt-0.5 text-xs leading-5 text-[#9BA19A]">
              {ui.t("treasury.pricesHint")}
            </p>
            <ul className="mt-2 grid gap-2 sm:grid-cols-2">
              {priceTargets.map((asset) => {
                const state = twapState(index, asset, now);
                const obs = index.observations[low(asset)];
                const waitLeft = obs
                  ? obs.timestamp + TWAP_MIN_WINDOW - now
                  : 0;
                const name = same(asset, index.token)
                  ? index.symbol
                  : assetName(ui, snap.assets[low(asset)]);
                return (
                  <li
                    key={asset}
                    className={cx(
                      "flex min-h-[48px] items-center justify-between gap-2 border border-white/10 px-3 py-1.5",
                      R_CTRL,
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block break-words text-sm font-semibold">
                        {name}
                      </span>
                      <span
                        className={cx(
                          "block text-[11px] leading-4",
                          state === "ready" ? ACCENT_TEXT : "text-[#9BA19A]",
                        )}
                      >
                        {state === "wait"
                          ? ui.t("twap.waitDetail", {
                              time: ui.f.duration(waitLeft),
                            })
                          : ui.t(`twap.${state}`)}
                      </span>
                    </span>
                    {state === "record" || state === "none" ? (
                      <div className="w-28 shrink-0">
                        {button(
                          observing === asset ? txObserve.state : "idle",
                          ui.t("treasury.record"),
                          guard(() => {
                            setObserving(asset);
                            void txObserve.run(
                              (step) => ctx.backend.observe(index, asset, step),
                              "toast.observed",
                            );
                          }),
                          false,
                        )}
                      </div>
                    ) : state === "ready" ? (
                      <Check
                        aria-hidden="true"
                        className={cx("h-4 w-4 shrink-0", ACCENT_TEXT)}
                      />
                    ) : (
                      <Clock
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0 text-[#9BA19A]"
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
          {index.cfg.accumulationBps > 0 ? (
            <ActionRow
              title={ui.t("treasury.runAcc")}
              status={
                <Chip tone={acc.ready ? "accent" : "muted"}>
                  {acc.ready
                    ? ui.t("treasury.ready")
                    : ui.t("treasury.notReady")}
                </Chip>
              }
              detail={
                !acc.pricesReady
                  ? ui.t("treasury.needPrices")
                  : now < acc.cooldownEnds
                    ? ui.t("treasury.cooldown", {
                        time: ui.f.duration(acc.cooldownEnds - now),
                      })
                    : acc.budget < index.cfg.minStrategyQuote
                      ? ui.t("treasury.belowMin", {
                          min: ui.f.usd(toNum(index.cfg.minStrategyQuote)),
                        })
                      : ui.t("treasury.accDetail", {
                          used: ui.f.usd(toNum(acc.used)),
                          pct: ui.f.pct(toNum(acc.scale), false),
                        })
              }
            >
              {button(
                txAcc.state,
                ui.t("treasury.runAccCta"),
                guard(() =>
                  txAcc.run(
                    (step) => ctx.backend.accumulate(index, acc.scale, step),
                    "toast.accumulated",
                  ),
                ),
                !acc.ready,
              )}
            </ActionRow>
          ) : null}
          {index.cfg.retirementBps > 0 ? (
            <ActionRow
              title={ui.t("treasury.runRet")}
              status={
                ret.budget > 0n ? (
                  <Chip tone={ret.accretive ? "accent" : "warn"}>
                    {ret.accretive
                      ? ui.t("treasury.accretive")
                      : ui.t("treasury.dilutive")}
                  </Chip>
                ) : null
              }
              detail={
                ret.state !== "ready" || !ret.inBand
                  ? ui.t("treasury.needSharePrice")
                  : now < ret.cooldownEnds
                    ? ui.t("treasury.cooldown", {
                        time: ui.f.duration(ret.cooldownEnds - now),
                      })
                    : ret.budget < index.cfg.minStrategyQuote
                      ? ui.t("treasury.belowMin", {
                          min: ui.f.usd(toNum(index.cfg.minStrategyQuote)),
                        })
                      : ui.t("treasury.retDetail", {
                          budget: ui.f.usd(toNum(ret.budget)),
                          shares: ui.f.shares(toNum(ret.shares)),
                          price: ui.f.price(ret.effective),
                        })
              }
            >
              {button(
                txRet.state,
                ui.t("treasury.runRetCta"),
                guard(() =>
                  txRet.run(
                    (step) => ctx.backend.retire(index, ret.budget, step),
                    "toast.retired",
                  ),
                ),
                !ret.ready,
              )}
            </ActionRow>
          ) : null}
          <ActionRow
            title={ui.t("treasury.forward")}
            detail={ui.t("treasury.forwardDetail", {
              value: ui.f.usd(toNum(creatorDue)),
            })}
          >
            {button(
              txForward.state,
              ui.t("treasury.forwardCta"),
              guard(() =>
                txForward.run(
                  (step) => ctx.backend.forward(index, step),
                  "toast.forwarded",
                ),
              ),
              creatorDue === 0n,
            )}
          </ActionRow>
          <p className="pt-3 text-xs leading-5 text-[#9BA19A]">
            {ui.t("treasury.footnote")}
          </p>
        </div>
      ) : null}
    </div>
  );
}
