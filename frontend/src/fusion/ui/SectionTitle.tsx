"use client";
import type { ReactNode } from "react";
import { FusionMark } from "../Brand";
import { cx } from "./classNames";
import { TEXT_DIM, TEXT_MUTED } from "./tokens";

export function SecNo({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      data-fusion-secno=""
      className={cx("mr-1.5 font-mono font-bold", TEXT_DIM)}
    >
      <span>{String(n).padStart(2, "0")}</span>
      <span data-fusion-slash=""> /</span>
    </span>
  );
}

export function SectionTitle({
  title,
  hint,
  right,
  n,
}: {
  title: string;
  hint?: string;
  right?: ReactNode;
  n?: number;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-0 items-start gap-2">
        <FusionMark className="mt-0.5 h-5 w-5 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
        <div className="min-w-0">
          <h3 className="text-base font-bold leading-snug">
            {n ? <SecNo n={n} /> : null}
            {title}
          </h3>
          {hint ? (
            <p className={cx("mt-0.5 text-xs leading-5", TEXT_MUTED)}>{hint}</p>
          ) : null}
        </div>
      </div>
      {right}
    </div>
  );
}
