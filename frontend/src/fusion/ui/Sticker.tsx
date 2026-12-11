"use client";
import type { ReactNode } from "react";
import { cx } from "./classNames";

export function Sticker({
  tone,
  children,
}: {
  tone: "new" | "hot" | "you";
  children: ReactNode;
}) {
  const fill =
    tone === "hot"
      ? "bg-[#FF7444]"
      : tone === "you"
        ? "bg-[#EEF1E2]"
        : "bg-[var(--fusion-accent,#D0FF00)]";
  return (
    <span
      data-sticker={tone}
      className={cx(
        "inline-block -rotate-3 border-2 border-[#0C0E09] px-1.5 font-mono text-[10px] font-black uppercase leading-4 tracking-wider text-[#0C0E09] shadow-[2px_2px_0_#EEF1E2]",
        fill,
      )}
    >
      <span>{children}</span>
    </span>
  );
}
