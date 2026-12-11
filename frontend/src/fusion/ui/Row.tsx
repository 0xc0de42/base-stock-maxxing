"use client";
import type { ReactNode } from "react";
import { cx } from "./classNames";
import { TEXT_MUTED } from "./tokens";

export function Row({
  label,
  value,
  valueClass,
}: {
  label: ReactNode;
  value: ReactNode;
  valueClass?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3 py-1">
      <dt className={cx("max-w-[58%] shrink-0", TEXT_MUTED)}>{label}</dt>
      <dd
        className={cx(
          "min-w-0 flex-1 break-words text-right font-semibold",
          valueClass,
        )}
      >
        {value}
      </dd>
    </div>
  );
}
