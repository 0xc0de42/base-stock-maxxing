"use client";
import { useCallback, useEffect, useMemo, useState } from "react";

function currentLocation() {
  if (typeof window === "undefined") return { pathname: "/", search: "" };
  const { pathname, search } = window.location;
  return { pathname, search };
}

/** History owns navigation independently of the wallet. Retire callbacks from a previous page or
 * account so a late launch confirmation cannot move a user who has already navigated away. */
export function useFusionNavigation(walletScope?: string) {
  const [location, setLocation] = useState(currentLocation);
  const owner = useMemo(() => ({ active: true }), [location, walletScope]);
  useEffect(() => {
    owner.active = true;
    const restore = () => {
      owner.active = false;
      setLocation(currentLocation());
    };
    window.addEventListener("popstate", restore);
    return () => {
      owner.active = false;
      window.removeEventListener("popstate", restore);
    };
  }, [owner]);
  const navigate = useCallback(
    (path: string, replace = false) => {
      if (!owner.active || path === location.pathname + location.search) return;
      if (replace) window.history.replaceState(null, "", path);
      else window.history.pushState(null, "", path);
      // Correcting the address stays on the same page, so its controls keep working until the next render replaces them.
      if (!replace) owner.active = false;
      setLocation(currentLocation());
    },
    [owner, location],
  );
  return { location, navigate };
}
