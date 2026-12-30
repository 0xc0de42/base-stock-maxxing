"use client";
import { useState, type CSSProperties } from "react";
import { Check, Copy, Share2, X } from "lucide-react";
import { X_POST_URL } from "../../config/constants";
import { Button } from "../ui/Button";
import { copyText } from "../ui/copyText";
import type { Ui } from "./context";

const PIECES = 28;
const TONES = ["var(--fusion-accent,#D0FF00)", "var(--fusion-line,#fff)", "var(--fusion-accent,#D0FF00)"];
/** Falling hazard stripes. Placement is fixed, so the burst looks the same every time. */
const pieces = Array.from({ length: PIECES }, (_, i): CSSProperties => ({
  left: `${(i * 37) % 100}%`,
  width: 6 + (i % 3) * 3,
  height: 22 + ((i * 7) % 4) * 9,
  background: TONES[i % TONES.length],
  animationDelay: `${((i * 13) % 10) * 45}ms`,
}));

const BURST_CSS =
  "[data-fusion-burst]{display:none}@media (prefers-reduced-motion:no-preference){[data-fusion-burst]{display:block}[data-fusion-burst]>i{position:absolute;top:0;opacity:0;animation:h-burst 1.7s cubic-bezier(.3,.1,.6,1) both}[data-fusion-live]{animation:h-stamp .32s cubic-bezier(.2,1.4,.4,1) both}}@keyframes h-burst{0%{opacity:1;transform:translateY(-15vh) rotate(45deg)}80%{opacity:1}100%{opacity:0;transform:translateY(105vh) translateX(-18vh) rotate(45deg)}}@keyframes h-stamp{from{opacity:0;transform:scale(1.06)}to{opacity:1;transform:none}}";

/** Greets the creator on the market they just launched, with the two ways to tell others about it. */
export function LaunchCelebration({
  t,
  ticker,
  path,
  onClose,
}: {
  t: Ui["t"];
  ticker: string;
  /** The market's page, without the origin. */
  path: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const url = () => window.location.origin + path;
  const share = () => {
    const query = new URLSearchParams({ text: t("launched.post", { ticker }), url: url() });
    window.open(`${X_POST_URL}?${query}`, "_blank", "noopener,noreferrer");
  };
  return (
    <section data-fusion-live="" className="relative bg-panel">
      <style>{BURST_CSS}</style>
      <div data-fusion-burst="" aria-hidden="true" className="pointer-events-none fixed inset-0 z-[80] overflow-hidden">
        {pieces.map((style, i) => (
          <i key={i} style={style} />
        ))}
      </div>
      <div data-hz-band="" aria-hidden="true" />
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 p-4 sm:p-5 sm:pr-16">
        <div role="status" className="mr-auto min-w-0 max-sm:pr-10">
          <h2 className="break-words text-2xl font-black leading-tight">{t("create.doneTitle", { ticker })}</h2>
          <p className="mt-1 text-sm text-muted">{t("launched.body")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3 [&>button]:whitespace-nowrap">
          <Button data-fusion-btn="primary" onClick={share}>
            <Share2 aria-hidden="true" className="h-4 w-4" />
            {t("launched.share")}
          </Button>
          <Button
            data-fusion-btn="secondary"
            variant="outline"
            onClick={() => copyText(url(), { onCopied: () => setCopied(true), onRefused: () => setCopied(false) })}
          >
            {copied ? (
              <Check aria-hidden="true" className="h-4 w-4" />
            ) : (
              <Copy aria-hidden="true" className="h-4 w-4" />
            )}
            {t(copied ? "launched.copied" : "launched.copy")}
          </Button>
        </div>
      </div>
      <button
        type="button"
        aria-label={t("common.close")}
        onClick={onClose}
        className="absolute right-2 top-5 grid h-11 w-11 place-items-center text-muted hover:text-white"
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </button>
    </section>
  );
}
