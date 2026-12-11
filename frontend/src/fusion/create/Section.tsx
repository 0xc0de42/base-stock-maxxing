"use client";
import type { ReactNode } from "react";
import { cx } from "../ui/classNames";

// A section inside a unified panel: divided from the one above by a full-width rule.
export function Section({
  children,
  className,
  first,
}: {
  children: ReactNode;
  className?: string;
  first?: boolean;
}) {
  return (
    <section
      data-fusion-split={first ? undefined : ""}
      className={cx(
        "p-4",
        first ? undefined : "border-t border-white/[0.08]",
        className,
      )}
    >
      {children}
    </section>
  );
}
