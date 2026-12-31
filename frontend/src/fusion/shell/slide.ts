import { flushSync } from "react-dom";

/** Everything that moves together: the boxes of the page, or only the market list below its title. */
type Part = "page" | "list";
export type SlideDirection = "forward" | "back";

let current: ViewTransition | undefined;

/** Slides the old boxes out and the new ones in, while the ticker, background and navigation stay where they are.
 * `change` must set the React state that swaps them. Without browser support, with reduced motion or in a hidden tab it
 * runs at once. Otherwise it runs a frame later, after the browser has kept a picture of the old boxes; calls made
 * meanwhile run in order. The styles are in ui/baseCss.ts. */
export function slide(part: Part, direction: SlideDirection, change: () => void): void {
  if (
    typeof document.startViewTransition !== "function" ||
    document.hidden ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return change();
  const root = document.documentElement;
  const top = () => document.querySelector(`[data-fusion-slides="${part}"]`)?.getBoundingClientRect().top ?? 0;
  root.dataset.fusionSlide = part;
  root.style.setProperty("--fusion-slide", direction === "forward" ? "1" : "-1");
  const transition = document.startViewTransition(() => {
    const before = top();
    flushSync(change);
    // The two pages can be scrolled differently. The old one leaves from where it was on screen.
    root.style.setProperty("--fusion-slide-from", `${before - top()}px`);
  });
  current = transition;
  const done = () => {
    if (current !== transition) return;
    current = undefined;
    delete root.dataset.fusionSlide;
    root.style.removeProperty("--fusion-slide");
    root.style.removeProperty("--fusion-slide-from");
  };
  // A newer slide skips this one, which rejects `ready`. The change itself has still been made.
  transition.ready.catch(() => undefined);
  transition.finished.then(done, done);
}
