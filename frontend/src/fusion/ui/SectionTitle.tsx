"use client";
import type { ReactNode } from "react";
import { FusionMark } from "../Brand";
import { cx } from "./classNames";
import { TEXT_DIM, TEXT_MUTED } from "./tokens";

/** `wide` is the number from the `lg` breakpoint up, for sections whose reading order changes with the layout. */
export function SecNo({ n, wide = n }: { n: number; wide?: number }) {
  const text = (value: number) => String(value).padStart(2, "0");
  return (
    <span aria-hidden="true" data-fusion-secno="" className={cx("mr-1.5 font-mono font-bold", TEXT_DIM)}>
      {wide === n ? (
        <span>{text(n)}</span>
      ) : (
        <>
          <span className="lg:hidden">{text(n)}</span>
          <span className="hidden lg:inline">{text(wide)}</span>
        </>
      )}
      <span data-fusion-slash=""> /</span>
    </span>
  );
}

export function SectionTitle({
  title,
  hint,
  right,
  n,
  wide,
}: {
  title: string;
  hint?: string;
  right?: ReactNode;
  n?: number;
  wide?: number;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-0 items-start gap-2">
        <FusionMark className="mt-0.5 h-5 w-5 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
        <div className="min-w-0">
          <h3 className="text-base font-bold leading-snug">
            {n ? <SecNo n={n} wide={wide} /> : null}
            {title}
          </h3>
          {hint ? <p className={cx("mt-0.5 text-xs leading-5", TEXT_MUTED)}>{hint}</p> : null}
        </div>
      </div>
      {right}
    </div>
  );
}
