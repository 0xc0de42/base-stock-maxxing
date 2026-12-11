import type { CSSProperties } from "react";

export const SHADES = [
  "bg-[var(--fusion-accent,#D0FF00)]",
  "bg-[#A6CC00]",
  "bg-[#7D9900]",
  "bg-[#546600]",
  "bg-[#9C85FF]",
  "bg-[#5B31FF]",
  "bg-[#3A1FB0]",
  "bg-[#F0B90B]",
  "bg-[#C9CEC8]",
  "bg-[#2E3800]",
];

export const SOLID_RED = "bg-[#D92D3F] text-white hover:bg-[#C42839]";

export const SOLID_GREEN = "bg-[#2EBD85] text-[#070808] hover:bg-[#28A877]";

export const FILL_RED = {
  "--fusion-fill": "#D92D3F",
  "--fusion-on-fill": "#FFFFFF",
} as CSSProperties;

export const FILL_GREEN = {
  "--fusion-fill": "#2EBD85",
  "--fusion-on-fill": "#070808",
} as CSSProperties;

export const ACCENT_TEXT = "text-[var(--fusion-accent,#D0FF00)]";

export const ACCENT_FILL =
  "bg-[var(--fusion-accent,#D0FF00)] text-[var(--fusion-on-accent,#070808)]";

export const ACCENT_BORDER = "border-[var(--fusion-accent,#D0FF00)]";

export const R_PANEL = "rounded-[var(--fusion-radius,14px)]";

export const R_CTRL = "rounded-[var(--fusion-radius-sm,9px)]";

// Quiet text actions (Save draft, Start over, Cancel): readable, never louder than the step content.
export const QUIET_BTN =
  "inline-flex min-h-[44px] items-center gap-1.5 px-2.5 text-[13px] font-semibold sm:px-3 lg:min-h-[36px]";

// Toolbar / filter / scope buttons share one size: 44px touch targets below desktop, compact at lg.
export const TOOL_BTN =
  "flex h-11 shrink-0 items-center gap-2 border border-white/15 bg-black/30 px-3 font-mono text-xs font-semibold uppercase tracking-wide hover:border-white/30 disabled:cursor-not-allowed disabled:opacity-50 lg:h-9";

// Role-named text colours. The Fusion skin (design/skinCss.ts) restyles these exact class strings, so they stay
// literal for both the skin selectors and Tailwind's static class discovery.

/** Secondary copy: labels, hints and descriptions. The skin maps it to --fusion-muted. */
export const TEXT_MUTED = "text-[#9BA19A]";

/** Tertiary metadata: section numbers, timestamps and addresses. The skin maps it to --fusion-dim. */
export const TEXT_DIM = "text-[#7C827C]";

/** Caution and pending states. */
export const TEXT_WARNING = "text-[#F0B90B]";

/** Error and destructive copy on dark surfaces. */
export const TEXT_DANGER = "text-[#FF9AA6]";
