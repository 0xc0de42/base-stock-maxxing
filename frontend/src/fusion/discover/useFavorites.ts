"use client";
import { useEffect, useState } from "react";
import { type Address, low } from "../core";
import { readFusionStorage } from "../shell/storage";

const FAV_KEY = "fusion.favs";

/**
 * Starred markets belong to the wallet. Production: the wallet signs the list and the indexer stores it, so it follows
 * the user across devices. Demo stand-in: the same list kept per address in browser storage.
 */
export function useFavorites(
  address?: Address,
): [ReadonlySet<string>, (token: Address) => void] {
  const key = address ? `${FAV_KEY}.${low(address)}` : null;
  const read = () => {
    if (!key) return new Set<string>();
    try {
      return new Set(
        (readFusionStorage(key) ?? "").split(",").filter(Boolean),
      );
    } catch {
      return new Set<string>();
    }
  };
  const [favs, setFavs] = useState<ReadonlySet<string>>(read);
  useEffect(() => setFavs(read()), [key]);
  const toggle = (token: Address) => {
    if (!key) return;
    setFavs((prev) => {
      const next = new Set(prev);
      if (!next.delete(low(token))) next.add(low(token));
      try {
        window.localStorage.setItem(key, [...next].join(","));
      } catch {
        /* session only */
      }
      return next;
    });
  };
  return [favs, toggle];
}
