"use client";
import type { ReactNode } from "react";
import { Flame } from "lucide-react";

export function FilterRow({
  icon: Icon,
  label,
  children,
}: {
  icon: typeof Flame;
  label: string;
  children: ReactNode;
}) {
  return (
    <div>
      <p className="mb-1.5 flex items-center gap-2 font-mono text-[11px] font-bold uppercase tracking-wider text-[#9BA19A]">
        <Icon aria-hidden="true" className="h-3.5 w-3.5" />
        {label}
      </p>
      {children}
    </div>
  );
}
