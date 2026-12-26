"use client";
import { none, some, type Option } from "@fusion/catalog-contracts";
import { Check } from "lucide-react";
import type { Ui } from "../shell/context";
import { cx } from "../ui/classNames";
import { SPLIT_COLORS } from "../ui/SplitBar";
import { R_CTRL, TEXT_MUTED } from "../ui/tokens";
import { FEE_MECHANISM_IDS, feeMechanismStatus, type FeeMechanismId, type FeeMechanismStatus } from "./feeMechanisms";

/** One swatch per mechanism, shared by the picker, the weight bar and the example table. */
export const FEE_MECHANISM_SWATCH: Record<FeeMechanismId, string> = {
  acc: SPLIT_COLORS.acc,
  creator: SPLIT_COLORS.creator,
  buyback: "bg-[#FF6B4A]",
  avantis: "bg-[#4DA3FF]",
};

export const feeMechanismName = (ui: Ui, id: FeeMechanismId) => ui.t(`vaultFee.mech.${id}.name`);

/** Mechanisms that settle where the creator is told they do. */
function offered(status: FeeMechanismStatus): boolean {
  switch (status) {
    case "live":
    case "allocation":
      return true;
    case "preview":
    case "unsupported":
      return false;
  }
}

/** Only live mechanisms go without a badge. */
export function feeMechanismBadge(ui: Ui, status: FeeMechanismStatus): Option<string> {
  switch (status) {
    case "live":
      return none();
    case "preview":
      return some(ui.t("vaultFee.mix.preview"));
    case "allocation":
      return some(ui.t("vaultFee.v6.allocation"));
    case "unsupported":
      return some(ui.t("vaultFee.v6.unsupported"));
  }
}

/**
 * Toggle cards for the fee mechanisms this deployment can settle; allocation mechanisms carry a badge.
 * An unconnected one appears only when a saved draft already uses it, so its share is never redirected unseen.
 */
export function FeeMechanismPicker({
  ui,
  selected,
  executionVersion,
  onToggle,
}: {
  ui: Ui;
  selected: ReadonlySet<FeeMechanismId>;
  executionVersion?: number;
  onToggle: (id: FeeMechanismId) => void;
}) {
  return (
    <ul className="grid gap-2 sm:grid-cols-2">
      {FEE_MECHANISM_IDS.filter((id) => offered(feeMechanismStatus(id, executionVersion)) || selected.has(id)).map(
        (id) => {
          const on = selected.has(id);
          const status = feeMechanismStatus(id, executionVersion);
          const badge = feeMechanismBadge(ui, status);
          const description = status === "allocation" ? `vaultFee.v6.${id}.desc` : `vaultFee.mech.${id}.desc`;
          return (
            <li key={id} className="min-w-0 sm:odd:last:col-span-2">
              <button
                type="button"
                aria-pressed={on}
                disabled={status === "unsupported"}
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
                    {badge.kind === "some" ? (
                      <span
                        className={cx(
                          "border px-1.5 text-[10px] font-semibold uppercase leading-4 tracking-wide",
                          R_CTRL,
                          on ? "border-current" : cx("border-white/15", TEXT_MUTED),
                        )}
                      >
                        {badge.value}
                      </span>
                    ) : null}
                  </span>
                  {/* The skin fills a pressed toggle with the accent, so a selected card's text follows its ink colour. */}
                  <span className={cx("mt-0.5 block text-xs leading-5", on ? "opacity-80" : TEXT_MUTED)}>
                    {ui.t(description)}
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
        },
      )}
    </ul>
  );
}
