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
  // The ticker stays at the top on desktop: other bars stick below it, and nothing is scrolled to under it.
  "@media (min-width:1024px){html:has([data-fusion-ticker]){--fusion-top:45px;scroll-padding-top:var(--fusion-top)}}",
  // Details that open inside a list row. Opening and closing take the same time, so two rows can trade places evenly.
  "[data-fusion-reveal]{display:grid;grid-template-rows:1fr}[data-fusion-reveal]>*{min-height:0;overflow:hidden}",
  "@media (prefers-reduced-motion:no-preference){[data-fusion-reveal]{animation:h-reveal .18s ease-out both}[data-fusion-reveal=close]{animation-name:h-conceal}}",
  "@media (prefers-reduced-motion:reduce){[data-fusion-reveal=close]{display:none}}",
  "@keyframes h-reveal{from{grid-template-rows:0fr;opacity:0}to{grid-template-rows:1fr;opacity:1}}@keyframes h-conceal{from{grid-template-rows:1fr;opacity:1}to{grid-template-rows:0fr;opacity:0}}",
  // An open grid card: one lime outline and shadow around the card and the part that grew out of it.
  "[data-fusion-card]>button{background:var(--fusion-surface,#0A0C0B)}[data-fusion-card]>[data-fusion-card-more]{border-color:rgba(255,255,255,.1)}[data-fusion-card=open]{filter:drop-shadow(var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 var(--fusion-accent,#D0FF00))}[data-fusion-card=open][data-fusion-card][data-fusion-card]>:is(button:first-child,[data-fusion-card-more]){border-color:var(--fusion-accent,#D0FF00)}",
  // Growing and popping overshoot a little and settle. `scale` leaves the pressed state's own transform alone.
  "@media (prefers-reduced-motion:no-preference){[data-fusion-card]{transition:scale .28s cubic-bezier(.3,1.7,.5,1)}[data-fusion-card=open]{scale:1.05}[data-fusion-qb]{transition:scale .28s cubic-bezier(.3,2.4,.5,1)}[data-fusion-qb]:not(:disabled):is(:hover,:focus-visible){scale:1.08}}",
  // Page changes (shell/slide.ts). Only the moving boxes are named, so everything else stays live. The ticker, the title
  // above the list and the phone's bottom bar are named as well, because the moving boxes would otherwise cover them.
  "[data-fusion-slide]{view-transition-name:none}[data-fusion-slide=page] [data-fusion-slides=page]{view-transition-name:fusion-page}[data-fusion-slide=list] [data-fusion-slides=list]{view-transition-name:fusion-list}[data-fusion-slide=list] [data-fusion-slides=title]{view-transition-name:fusion-title}[data-fusion-slide] [data-fusion-slides=ticker]{view-transition-name:fusion-ticker}[data-fusion-slide] [data-fusion-slides=bar]{view-transition-name:fusion-bar}",
  "::view-transition{pointer-events:none}::view-transition-group(*){animation:none}::view-transition-old(*){display:none}::view-transition-new(*){animation:none;mix-blend-mode:normal}",
  // Boxes disappear at the edge of the page column, and before the navigation where the column reaches under it
  // (`lg:pl-20` in FusionView). A list stays inside its panel.
  "::view-transition-group(fusion-page){clip-path:inset(0 0 -200vh)}::view-transition-group(fusion-list){clip-path:inset(0)}",
  "@media (min-width:1024px) and (max-width:1359.98px){::view-transition-group(fusion-page){clip-path:inset(0 0 -200vh 72px)}}",
  "::view-transition-old(fusion-page),::view-transition-old(fusion-list){display:block;mix-blend-mode:normal;top:var(--fusion-slide-from,0px);animation:h-slide-out .36s cubic-bezier(.3,.7,.2,1) both}",
  "::view-transition-new(fusion-page),::view-transition-new(fusion-list){animation:h-slide-in .36s cubic-bezier(.3,.7,.2,1) both}",
  "@keyframes h-slide-out{to{transform:translateX(calc(var(--fusion-slide,1) * -100%))}}@keyframes h-slide-in{from{transform:translateX(calc(var(--fusion-slide,1) * 100%))}}",
].join("\n");
