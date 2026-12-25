"use client";
import { useEffect, useState } from "react";
import type { LiveSnapshot } from "./types";
import { loadPortfolioImage, portfolioImageKey } from "./portfolioImages";

/** Image gateways never delay registry discovery, market access or trading. */
export function usePortfolioImages(snapshot?: LiveSnapshot) {
  const [images, setImages] = useState<Record<string, string>>({});
  useEffect(() => {
    let active = true;
    if (!snapshot) return;
    const current: Record<string, string> = {};
    async function load() {
      if (!snapshot) return;
      for (let i = 0; i < snapshot.markets.length && active; i += 4) {
        await Promise.all(
          snapshot.markets.slice(i, i + 4).map(async (market) => {
            const image = await loadPortfolioImage(snapshot.chainId, market);
            if (image) current[portfolioImageKey(snapshot.chainId, market)] = image;
          }),
        );
        if (active) setImages({ ...current });
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [snapshot]);
  return images;
}
