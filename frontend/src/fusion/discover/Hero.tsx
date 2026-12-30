"use client";
import { ChevronRight, Rocket } from "lucide-react";
import type { Ui } from "../shell/context";
import { BrandTile } from "../ui/BrandTile";

/** Static hero: renders before market data loads so the largest paint never waits on the network. */
export function Hero({ ui, onLaunch, connecting = false }: { ui: Ui; onLaunch?: () => void; connecting?: boolean }) {
  return (
    <section data-fusion-hero="" className="p-3 sm:p-6 lg:py-5">
      <div className="flex min-w-0 flex-col items-start gap-3 sm:gap-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:gap-6">
          {/* Beside the title on desktop, so the brand takes no height from the list below. */}
          <span className="flex shrink-0 items-center gap-2.5 lg:flex-col lg:gap-1.5">
            <BrandTile />
            <span className="text-lg font-black leading-tight tracking-tight">{ui.t("app.name")}</span>
          </span>
          <div>
            {/* Two lines at every width. Not text-* classes: the skin's type scale would override their breakpoints. */}
            <h1 className="whitespace-pre-line text-[min(4.3vw,34px)] font-black leading-none tracking-tight lg:text-[22px] xl:text-[26px] min-[1360px]:text-[29px]">
              {ui.t("hero.title")}
            </h1>
            <p className="mt-1.5 max-w-[52ch] text-sm leading-5 sm:mt-2 sm:leading-6 text-muted sm:text-base">
              {ui.t("hero.body")}
            </p>
          </div>
        </div>
        {/* The minimum width is that of the final label, so nothing beside or below moves once the chain answers. */}
        <button
          type="button"
          data-hz-launch=""
          data-fusion-mega=""
          disabled={!onLaunch}
          aria-busy={connecting}
          onClick={onLaunch}
          className="group flex min-h-[56px] sm:min-h-[68px] disabled:opacity-50 w-full items-center justify-between gap-3 border-[3px] border-ink bg-accent px-4 text-left text-ink sm:w-auto sm:min-w-[396px] sm:gap-4 sm:px-6 lg:shrink-0"
        >
          <span className="flex items-center gap-3">
            <Rocket aria-hidden="true" className="h-7 w-7 shrink-0" />
            {/* One line on phones: the skin's mono label needs ~10.2× its font size in width, and the button
                leaves it the viewport minus ~144px once the decorative chevron is hidden below `sm`. Fixed px
                steps, because the skin's type scale overrides the plain text-* classes ahead of any min-[…] variant. */}
            <span className="whitespace-nowrap text-[16px] font-black uppercase leading-none tracking-tight min-[360px]:text-[20px] min-[390px]:text-[23px] sm:text-2xl">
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
