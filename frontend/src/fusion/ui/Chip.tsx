"use client";
import type { ReactNode } from "react";
import { cx } from "./classNames";
import { ACCENT_TEXT, TEXT_DANGER, TEXT_MUTED, TEXT_WARNING } from "./tokens";

export function Chip({
  children,
  tone = "default",
}: {
  children: ReactNode;
  tone?: "default" | "accent" | "gold" | "violet" | "muted" | "warn";
}) {
  const tones = {
    default: "border-white/15 text-[#D4D4D4]",
    accent: cx(
      "border-[var(--fusion-accent,#D0FF00)]/50 bg-[#101400]",
      ACCENT_TEXT,
    ),
    gold: cx("border-[#F0B90B]/50 bg-[#1A1305]", TEXT_WARNING),
    violet: "border-[#5B31FF]/70 bg-[#5B31FF]/20 text-[#DCD3FF]",
    muted: cx("border-white/10", TEXT_MUTED),
    warn: cx("border-[#F6465D]/40 bg-[#F6465D]/10", TEXT_DANGER),
  };
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 py-0.5 text-xs font-semibold leading-5",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}
