"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { slide, type SlideDirection } from "./slide";

/** Home is to the left of every other page. */
const directionTo = (path: string): SlideDirection =>
  new URL(path, window.location.origin).pathname === "/" ? "back" : "forward";

function currentLocation() {
  if (typeof window === "undefined") return { pathname: "/", search: "" };
  const { pathname, search } = window.location;
  return { pathname, search };
}

/** History owns navigation independently of the wallet. Retire callbacks from a previous page or
 * account so a late launch confirmation cannot move a user who has already navigated away. */
export function useFusionNavigation(walletScope?: string) {
  const [location, setLocation] = useState(currentLocation);
  /** The page asked for last. A slide shows it a frame later, and a choice made meanwhile is compared with this one. */
  const asked = useRef(location.pathname + location.search);
  const owner = useMemo(() => ({ active: true }), [location, walletScope]);
  useEffect(() => {
    owner.active = true;
    const restore = (event: PopStateEvent) => {
      owner.active = false;
      asked.current = window.location.pathname + window.location.search;
      const show = () => setLocation(currentLocation());
      // A swipe back has already been animated by the browser.
      if (event.hasUAVisualTransition) show();
      else slide("page", directionTo(window.location.pathname), show);
    };
    window.addEventListener("popstate", restore);
    return () => {
      owner.active = false;
      window.removeEventListener("popstate", restore);
    };
  }, [owner]);
  const navigate = useCallback(
    (path: string, replace = false) => {
      const here = location.pathname + location.search;
      if (!owner.active || path === (replace ? here : asked.current)) return;
      // Correcting the address stays on the same page, so its controls keep working until the next render replaces them.
      if (replace) {
        // The visitor is already leaving: the page they asked for goes on top of this entry.
        if (asked.current === here) asked.current = path;
        window.history.replaceState(null, "", path);
        setLocation(currentLocation());
        return;
      }
      asked.current = path;
      const direction = directionTo(path);
      slide("page", direction, () => {
        window.history.pushState(null, "", path);
        owner.active = false;
        // A page opens at its top. The market list instead returns to where it was left, while it renders.
        const toTop = () => window.scrollTo({ top: 0, behavior: "instant" });
        if (direction === "back") toTop();
        flushSync(() => setLocation(currentLocation()));
        if (direction === "forward") toTop();
      });
    },
    [owner, location],
  );
  return { location, navigate };
}
