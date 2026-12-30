"use client";
import { ArrowLeft } from "lucide-react";
import type { Ui } from "../shell/context";

/** The one way back to the list, identical while a market loads, fails and is open. It is a quiet line inside the
 * market's own panel: leaving is always possible, but never the main thing to do here. */
export function BackButton({ t, onBack }: { t: Ui["t"]; onBack: () => void }) {
  return (
    <button
      type="button"
      onClick={onBack}
      className="-ml-1 inline-flex min-h-[44px] items-center gap-1.5 px-1 font-mono text-xs font-bold uppercase text-muted hover:text-white lg:min-h-[28px]"
    >
      <ArrowLeft aria-hidden="true" className="h-4 w-4" />
      {t("nav.markets")}
    </button>
  );
}
