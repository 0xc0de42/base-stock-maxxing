"use client";
import { Check } from "lucide-react";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { SPLIT_COLORS } from "../ui/SplitBar";
import { R_CTRL, TEXT_MUTED } from "../ui/tokens";
import { FEE_MECHANISM_IDS, type FeeMechanismId } from "./feeMechanisms";

/** One swatch per mechanism, shared by the picker, the weight bar and the example table. */
export const FEE_MECHANISM_SWATCH: Record<FeeMechanismId, string> = {
  acc: SPLIT_COLORS.acc,
  creator: SPLIT_COLORS.creator,
};

export const feeMechanismName = (ui: Ui, id: FeeMechanismId) => ui.t(`vaultFee.mech.${id}.name`);

export function FeeMechanismPicker({
  ui,
  selected,
  onToggle,
}: {
  ui: Ui;
  selected: ReadonlySet<FeeMechanismId>;
  onToggle: (id: FeeMechanismId) => void;
}) {
  return (
    <ul className="grid gap-2 sm:grid-cols-2">
      {FEE_MECHANISM_IDS.map((id) => {
        const on = selected.has(id);
        return (
          <li key={id} className="min-w-0 sm:odd:last:col-span-2">
            <button
              type="button"
              aria-pressed={on}
              onClick={() => onToggle(id)}
              className={cx(
                "flex h-full w-full min-w-0 items-start gap-3 border px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                R_CTRL,
                on
                  ? "border-[var(--fusion-accent,#D0FF00)] bg-[var(--fusion-accent,#D0FF00)] text-[#070808]"
                  : "border-white/15 hover:border-white/30",
              )}
            >
              <span
                aria-hidden="true"
                className={cx("mt-1 h-3 w-3 shrink-0", FEE_MECHANISM_SWATCH[id], on && "border border-current")}
              />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-sm font-semibold">{feeMechanismName(ui, id)}</span>
                </span>
                {/* The skin fills a pressed toggle with the accent, so a selected card's text follows its ink colour. */}
                <span className={cx("mt-0.5 block text-xs leading-5", on ? "opacity-80" : TEXT_MUTED)}>
                  {ui.t(`vaultFee.mech.${id}.desc`)}
                </span>
              </span>
              <span
                aria-hidden="true"
                className={cx(
                  "grid h-5 w-5 shrink-0 place-items-center border",
                  R_CTRL,
                  on ? "border-current" : "border-white/20",
                )}
              >
                {on ? <Check className="h-3.5 w-3.5" /> : null}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
