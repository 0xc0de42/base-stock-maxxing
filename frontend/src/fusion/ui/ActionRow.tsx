"use client";
import type { ReactNode } from "react";

export function ActionRow({
  title,
  detail,
  status,
  children,
}: {
  title: string;
  detail: ReactNode;
  status?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          {title}
          {status}
        </p>
        <div className="mt-0.5 text-xs leading-5 text-[#9BA19A]">{detail}</div>
      </div>
      {children ? (
        <div className="w-full shrink-0 sm:w-44">{children}</div>
      ) : null}
    </div>
  );
}
