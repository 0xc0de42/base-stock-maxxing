"use client";
import { ChevronRight, Rocket } from "lucide-react";
import type { Ui } from "../shell/context";
import { BrandTile } from "../ui/BrandTile";

/** Static hero: renders before market data loads so the largest paint never waits on the network. */
export function Hero({ ui, onLaunch, connecting = false }: { ui: Ui; onLaunch?: () => void; connecting?: boolean }) {
  return (
    <section data-fusion-hero="" className="p-4 sm:p-6">
      <div className="flex min-w-0 flex-col items-start gap-5">
        <span className="flex items-center gap-2.5">
          <BrandTile />
          <span className="min-w-0">
            <span className="block text-base font-black leading-tight tracking-tight">
              {ui.t("app.name")}
            </span>
            <span className="block text-[11px] leading-tight text-[#9BA19A]">
              {ui.t("app.tagline")}
            </span>
          </span>
        </span>
        <div>
          <h1 className="whitespace-pre-line text-3xl font-black leading-[0.95] tracking-tight sm:text-5xl">
            {ui.t("hero.title")}
          </h1>
          <p className="mt-3 max-w-[52ch] text-sm leading-6 text-[#9BA19A] sm:text-base">
            {ui.t("hero.body")}
          </p>
        </div>
        <button
          type="button"
          data-hz-launch=""
          data-fusion-mega=""
          disabled={!onLaunch}
          aria-busy={connecting}
          onClick={onLaunch}
          className="group flex min-h-[76px] disabled:opacity-50 w-full items-center justify-between gap-3 border-[3px] border-[#070808] bg-[var(--fusion-accent,#D0FF00)] px-4 text-left text-[#070808] sm:w-auto sm:min-w-[380px] sm:gap-4 sm:px-6"
        >
          <span className="flex items-center gap-3">
            <Rocket aria-hidden="true" className="h-7 w-7 shrink-0" />
            {/* One line on phones: the skin's mono label needs ~10.2× its font size in width, and the button
                leaves it the viewport minus ~144px once the decorative chevron is hidden below `sm`. Fixed px
                steps, because the skin's type scale overrides the plain text-* classes ahead of any min-[…] variant. */}
            <span className="whitespace-nowrap text-[16px] font-black uppercase leading-none tracking-tight min-[360px]:text-[20px] min-[390px]:text-[23px] sm:text-3xl">
              {ui.t(connecting ? "load.connecting" : "hero.launch")}
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className="hidden h-8 w-8 shrink-0 transition-transform group-hover:translate-x-1 sm:block"
          />
        </button>
      </div>
    </section>
  );
}
