// Interaction rules that apply with or without the skin: one visible focus ring, disabled cursor,
// 44px touch targets below desktop, and dev tools lifted above the mobile bottom bar.
export const BASE_CSS = [
  '[data-fusion-root] :is(button,a[href],select,textarea,summary,[role="tab"],[tabindex]:not([tabindex="-1"])):focus-visible{outline:2px solid var(--fusion-accent,#D0FF00);outline-offset:2px;box-shadow:0 0 0 4px var(--fusion-bg,#050606)}',
  "[data-fusion-root] input:focus-visible{outline:2px solid var(--fusion-accent,#D0FF00);outline-offset:1px}",
  "[data-fusion-root] [data-fusion-bottom] button[data-fusion-tab]:focus-visible{outline-offset:-4px}",
  '[data-fusion-root] :is(button,[role="tab"]):disabled{cursor:not-allowed}',
  "[data-fusion-root] button[data-fusion-qb]:disabled{cursor:progress}",
  '@media (max-width:1023.98px){[data-fusion-root] button[data-ui="button"]:not([class*="min-h-"]){min-height:44px}[data-fusion-root] [data-fusion-panel]{bottom:88px}}',
  "html:has([data-fusion-root]){scroll-behavior:smooth}",
  "@media (prefers-reduced-motion:reduce){html:has([data-fusion-root]),[data-fusion-root],[data-fusion-root] *{scroll-behavior:auto}}",
  // Details that open inside a list row. Opening and closing take the same time, so two rows can trade places evenly.
  "[data-fusion-reveal]{display:grid;grid-template-rows:1fr}[data-fusion-reveal]>*{min-height:0;overflow:hidden}",
  "@media (prefers-reduced-motion:no-preference){[data-fusion-reveal]{animation:h-reveal .18s ease-out both}[data-fusion-reveal=close]{animation-name:h-conceal}}",
  "@media (prefers-reduced-motion:reduce){[data-fusion-reveal=close]{display:none}}",
  "@keyframes h-reveal{from{grid-template-rows:0fr;opacity:0}to{grid-template-rows:1fr;opacity:1}}@keyframes h-conceal{from{grid-template-rows:1fr;opacity:1}to{grid-template-rows:0fr;opacity:0}}",
].join("\n");
