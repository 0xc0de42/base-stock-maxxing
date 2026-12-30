export { Button, TxButton, type TxButtonState } from "@/src/ui";

// Fusion button tiers. The template Button/TxButton keep their behaviour (loading, tx states, checker
// semantics) but lose the template's cut-corner chamfer: every vault button is a square-edged block.
//   primary   lime fill, ink border, offset shadow: the one main action in a view
//   secondary outline with offset shadow: alternatives (Back, Clear, Reset)
//   quiet     text action with an underline on hover: utilities (Save draft, Start over, Fusion crumb)
//   fill      trade buttons, buy/sell colour from --fusion-fill
// Big flow actions (hero CTA, Next, Launch market) use the existing data-fusion-mega style.
export const BUTTON_CSS = [
  '[data-fusion-root] button[data-fusion-btn],[data-fusion-root] button[data-ui="button"][data-fusion-mega]{clip-path:none;border-radius:var(--fusion-radius-sm,0px);transition:transform .08s ease-out,box-shadow .08s ease-out,background-color .12s,color .12s,border-color .12s}',
  '[data-fusion-root] button[data-fusion-btn]::before,[data-fusion-root] button[data-ui="button"][data-fusion-mega]::before{display:none}',
  '[data-fusion-root] button[data-fusion-btn]:not([data-fusion-btn="quiet"]){font-family:"JetBrains Mono",ui-monospace,monospace;font-weight:800;letter-spacing:.08em;text-transform:uppercase}',
  '[data-fusion-root] button[data-fusion-btn="primary"][data-fusion-btn][data-fusion-btn]{background:var(--fusion-accent,#D0FF00);color:var(--fusion-ink,#070808);border:var(--fusion-bw,2px) solid var(--fusion-ink,#070808);box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 var(--fusion-fg,#F2F0E6)}',
  "[data-fusion-root] button[data-fusion-fill][data-fusion-fill][data-fusion-fill]{background:var(--fusion-fill);color:var(--fusion-on-fill);border:var(--fusion-bw,2px) solid var(--fusion-ink,#070808);box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 var(--fusion-fg,#F2F0E6)}",
  '[data-fusion-root] button[data-fusion-btn="secondary"][data-fusion-btn][data-fusion-btn],[data-fusion-root] button[data-fusion-btn="danger"][data-fusion-btn][data-fusion-btn]{background:transparent;color:var(--fusion-fg,#F2F0E6);border:var(--fusion-bw,2px) solid var(--fusion-line,#F2F0E6);box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 var(--fusion-shadow,#D0FF00)}',
  '[data-fusion-root] button[data-fusion-btn="danger"][data-fusion-btn][data-fusion-btn]{color:#FF9AA6;border-color:#F6465D;box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 #F6465D}',
  '[data-fusion-root] button:is([data-fusion-btn="primary"],[data-fusion-btn="secondary"],[data-fusion-btn="danger"],[data-fusion-fill]):not(:disabled):hover{transform:translate(-1px,-1px);box-shadow:calc(var(--fusion-s3x,3px) + 1px) calc(var(--fusion-s3y,3px) + 1px) 0 var(--fusion-fg,#F2F0E6)}',
  '[data-fusion-root] button[data-fusion-btn="secondary"]:not(:disabled):hover{color:var(--fusion-accent,#D0FF00);border-color:var(--fusion-accent,#D0FF00);box-shadow:calc(var(--fusion-s3x,3px) + 1px) calc(var(--fusion-s3y,3px) + 1px) 0 var(--fusion-accent,#D0FF00)}',
  '[data-fusion-root] button:is([data-fusion-btn="primary"],[data-fusion-btn="secondary"],[data-fusion-btn="danger"],[data-fusion-fill]):not(:disabled):active{transform:translate(var(--fusion-s3x,3px),var(--fusion-s3y,3px));box-shadow:none}',
  '[data-fusion-root] button[data-fusion-btn="quiet"][data-fusion-btn][data-fusion-btn]{background:transparent;border:0;box-shadow:none;color:#D4D4D4;text-decoration:underline;text-decoration-color:transparent;text-decoration-thickness:2px;text-underline-offset:5px}',
  '[data-fusion-root] button[data-fusion-btn="quiet"]:not(:disabled):hover{color:var(--fusion-fg,#FFFFFF);text-decoration-color:var(--fusion-accent,#D0FF00)}',
  '[data-fusion-root] button[data-fusion-btn="quiet"][data-fusion-tone="danger"]:not(:disabled):hover{color:#FF9AA6;text-decoration-color:#F6465D}',
  "[data-fusion-root] button:is([data-fusion-btn],[data-fusion-fill]):disabled{opacity:.45;box-shadow:none;transform:none}",
  '[data-fusion-root] button[data-fusion-btn][aria-busy="true"]:disabled{opacity:1;cursor:progress}',
].join("\n");
