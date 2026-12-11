"use client";
import type { ReactNode } from "react";
import { cx } from "./classNames";
import { R_CTRL, TEXT_MUTED } from "./tokens";

export function StatBox({
  label,
  value,
  valueClass,
  hint,
}: {
  label: string;
  value: ReactNode;
  valueClass?: string;
  hint?: ReactNode;
}) {
  return (
    <div
      className={cx("min-w-0 border border-white/10 bg-black/30 p-3", R_CTRL)}
    >
      <p className={cx("text-xs", TEXT_MUTED)}>{label}</p>
      <p
        className={cx(
          "mt-1 break-words font-mono text-lg font-bold leading-tight",
          valueClass,
        )}
      >
        {value}
      </p>
      {hint ? (
        <p className={cx("mt-1 text-xs leading-5", TEXT_MUTED)}>{hint}</p>
      ) : null}
    </div>
  );
}
