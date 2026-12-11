"use client";
import { ArrowLeft } from "lucide-react";
import type { Ctx } from "./context";

export function Crumb({
  ctx,
  here,
  onUp,
}: {
  ctx: Ctx;
  here: string;
  onUp: () => void;
}) {
  if (ctx.navStyle !== "crumb") return null;
  return (
    <nav
      aria-label={ctx.ui.t("nav.crumb")}
      className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider"
    >
      <button
        type="button"
        data-fusion-btn="quiet"
        onClick={onUp}
        className="-ml-2 flex min-h-[44px] items-center gap-1.5 px-2 text-[#9BA19A] hover:text-white lg:min-h-[32px]"
      >
        <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5" />
        {ctx.ui.t("app.name")}
      </button>
      <span aria-hidden="true" className="text-[#535946]">
        /
      </span>
      <span aria-current="page" className="truncate">
        {here}
      </span>
    </nav>
  );
}
