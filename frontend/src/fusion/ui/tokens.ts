import type { CSSProperties } from "react";

export const SHADES = [
  "bg-accent",
  "bg-[#A6CC00]",
  "bg-[#7D9900]",
  "bg-[#546600]",
  "bg-violet",
  "bg-indigo",
  "bg-[#3A1FB0]",
  "bg-warning",
  "bg-sand",
  "bg-[#2E3800]",
];

export const SOLID_RED = "bg-down text-white hover:bg-down-strong";

export const SOLID_GREEN = "bg-up text-ink hover:bg-up-strong";

export const FILL_RED = {
  "--fusion-fill": "#D92D3F",
  "--fusion-on-fill": "#FFFFFF",
} as CSSProperties;

export const FILL_GREEN = {
  "--fusion-fill": "#2EBD85",
  "--fusion-on-fill": "#070808",
} as CSSProperties;

export const ACCENT_TEXT = "text-accent";

export const ACCENT_FILL = "bg-accent text-on-accent";

/** The panel color alone, for parts of a panel that cover its content. `bg-panel` would add a border and shadow. */
export const SURFACE = "bg-[var(--fusion-surface,#0A0C0B)]";

export const R_PANEL = "rounded-[var(--fusion-radius,14px)]";

export const R_CTRL = "rounded-[var(--fusion-radius-sm,9px)]";

// Quiet text actions (Save draft, Start over, Cancel): readable, never louder than the step content.
export const QUIET_BTN =
  "inline-flex min-h-[44px] items-center gap-1.5 px-2.5 text-xs font-semibold sm:px-3 lg:min-h-[36px]";

// Toolbar / filter / scope buttons share one size: 44px touch targets below desktop, compact at lg.
export const TOOL_BTN =
  "flex h-11 shrink-0 items-center gap-2 border border-white/15 bg-black/30 px-3 font-mono text-xs font-semibold uppercase tracking-wide hover:border-white/30 disabled:cursor-not-allowed disabled:opacity-50 lg:h-9";

// Role-named text colors, defined in tailwind.config.ts.

/** Secondary copy: labels, hints and descriptions. The skin maps it to --fusion-muted. */
export const TEXT_MUTED = "text-muted";

/** Tertiary metadata: section numbers, timestamps and addresses. The skin maps it to --fusion-dim. */
export const TEXT_DIM = "text-dim";

/** Caution and pending states. */
export const TEXT_WARNING = "text-warning";

/** Error and destructive copy on dark surfaces. */
export const TEXT_DANGER = "text-danger";
