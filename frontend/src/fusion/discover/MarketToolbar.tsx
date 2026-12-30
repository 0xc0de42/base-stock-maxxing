"use client";
import { ChevronDown, LayoutGrid, LayoutList, Percent, Zap } from "lucide-react";
import { Input } from "@/src/ui";
import type { DiscoverContext, Ui } from "../shell/context";
import { ChipRow } from "../ui/ChipRow";
import { cx } from "../ui/classNames";
import { FilterRow } from "../ui/FilterRow";
import { ACCENT_TEXT, TOOL_BTN } from "../ui/tokens";
import type { ViewMode } from "../ui/viewMode";
import type { QuickBuySettings } from "./quickBuySettings";

const QB_AMOUNTS = ["5", "10", "25", "50", "100", "250", "500"];
const QB_SLIPPAGE = ["0.5", "1", "2", "5"];
const QUOTE_SYMBOL = "USDC";

/** List / grid switch for the market list. */
export function ViewToggle({ ui, view, onChange }: { ui: Ui; view: ViewMode; onChange: (next: ViewMode) => void }) {
  const option = (id: ViewMode, label: string, Icon: typeof LayoutList) => (
    <button
      type="button"
      aria-pressed={view === id}
      aria-label={label}
      title={label}
      onClick={() => onChange(id)}
      className={cx(
        "-my-px grid h-11 w-11 place-items-center lg:h-9 lg:w-9",
        view === id ? ACCENT_TEXT : "text-muted hover:text-white",
      )}
    >
      <Icon aria-hidden="true" className="h-4 w-4" />
    </button>
  );
  return (
    <div
      role="group"
      aria-label={ui.t("discover.view")}
      className="flex h-11 items-center border border-white/15 bg-black/30 lg:h-9"
    >
      {option("list", ui.t("discover.viewList"), LayoutList)}
      <span aria-hidden="true" className="h-4 w-px bg-white/15" />
      {option("grid", ui.t("discover.viewGrid"), LayoutGrid)}
    </div>
  );
}

/** Quick Buy amount/slippage button and its popover. Rendered inside a relative toolbar, which anchors the popover. */
export function QuickBuyMenu({
  ctx,
  qb,
  setQb,
  open,
  onToggle,
}: {
  ctx: DiscoverContext;
  qb: QuickBuySettings;
  setQb: (next: QuickBuySettings) => void;
  open: boolean;
  onToggle: () => void;
}) {
  const { ui } = ctx;
  return (
    <>
      <button
        type="button"
        disabled={!ctx.snap}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={onToggle}
        className={cx(TOOL_BTN, "border-accent max-sm:flex-1 max-sm:justify-center")}
      >
        <Zap aria-hidden="true" className={cx("h-3.5 w-3.5", ACCENT_TEXT)} />
        <span className="max-sm:sr-only">{ui.t("qb.label")}</span>
        <span className={cx("whitespace-nowrap", ACCENT_TEXT)}>
          {qb.amount} {QUOTE_SYMBOL}
        </span>
        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label={ui.t("qb.label")}
          className="absolute right-4 top-full z-30 mt-2 w-[300px] space-y-4 border-2 border-white/80 bg-panel p-4 shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
        >
          <FilterRow icon={Zap} label={ui.t("qb.amount")}>
            <ChipRow
              label={ui.t("qb.amount")}
              value={QB_AMOUNTS.includes(qb.amount) ? qb.amount : null}
              options={QB_AMOUNTS}
              onChange={(amount) => setQb({ ...qb, amount })}
            />
            <label className="mt-2 flex items-center gap-2">
              <span className="text-xs text-muted">{ui.t("qb.custom")}</span>
              <Input
                inputMode="decimal"
                autoComplete="off"
                value={qb.amount}
                onChange={(event: { target: { value: string } }) =>
                  setQb({ ...qb, amount: event.target.value.replace(/[^0-9.]/g, "") })
                }
                className="h-9 w-28"
              />
              <span className="text-xs font-semibold">{QUOTE_SYMBOL}</span>
            </label>
          </FilterRow>
          <FilterRow icon={Percent} label={ui.t("trade.slippage")}>
            <ChipRow
              label={ui.t("trade.slippage")}
              value={qb.slippage}
              options={QB_SLIPPAGE}
              onChange={(slippage) => setQb({ ...qb, slippage })}
              format={(s) => `${s}%`}
            />
          </FilterRow>
          <p className="text-xs leading-5 text-dim">{ui.t("qb.note")}</p>
        </div>
      ) : null}
    </>
  );
}
