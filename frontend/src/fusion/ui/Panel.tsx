"use client";
import type { ReactNode } from "react";
import { cx } from "./classNames";
import { R_PANEL } from "./tokens";

export function Panel({
  children,
  className,
  role,
}: {
  children: ReactNode;
  className?: string;
  role?: string;
}) {
  return (
    <section
      role={role}
      className={cx(
        R_PANEL,
        "border border-white/[0.08] bg-[#0A0C0B] p-4",
        className,
      )}
    >
      {children}
    </section>
  );
}
