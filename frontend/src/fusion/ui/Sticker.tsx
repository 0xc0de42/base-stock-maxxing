"use client";
import type { ReactNode } from "react";
import { cx } from "./classNames";

export function Sticker({ tone, children }: { tone: "new" | "hot" | "you"; children: ReactNode }) {
  const fill = tone === "hot" ? "bg-orange" : tone === "you" ? "bg-[#EEF1E2]" : "bg-accent";
  return (
    <span
      data-sticker={tone}
      className={cx(
        "inline-block -rotate-3 border-2 border-ink px-1.5 font-mono text-micro font-black uppercase leading-4 tracking-wider text-ink shadow-[2px_2px_0_#EEF1E2]",
        fill,
      )}
    >
      <span>{children}</span>
    </span>
  );
}
