import { isHexString } from "ethers";
import type { Address, Hex } from "../types";
import { BASE_CLANKER_DEPLOYMENTS } from "./clanker-deployments";
import { searchClankerAssets, type ClankerAssetPage, type ClankerIndexedAsset } from "./clanker-index";

type LaunchHint = { factory: Address; txHash: Hex };
const hints = new Map<string, LaunchHint>();
const pending = new Map<string, Promise<LaunchHint | undefined>>();
let queue: Promise<void> = Promise.resolve();

// Only the early factories need a transaction locator. The receipt on the selected
// chain independently proves the emitter, creation event, token and position ID.
export function rememberClankerLaunchHints(rows: Pick<ClankerIndexedAsset, "token" | "factory" | "txHash">[]) {
  for (const row of rows) {
    if (!isHexString(row.txHash, 32) || !BASE_CLANKER_DEPLOYMENTS.some(d =>
      (d.version === "v0" || d.version === "v1") && d.factory === row.factory)) continue;
    if (hints.size >= 1024) hints.delete(hints.keys().next().value!);
    hints.set(row.token.toLowerCase(), { factory: row.factory, txHash: row.txHash as Hex });
  }
}

export function forgetClankerLaunchHint(token: Address) {
  hints.delete(token.toLowerCase());
}

export async function legacyLaunchHint(token: Address) {
  const key = token.toLowerCase();
  const cached = hints.get(key);
  if (cached) return cached;
  const existing = pending.get(key);
  if (existing) return existing;

  // Share concurrent lookups and leave capacity on /api/assets for the active discovery feeds.
  const lookup = queue.then(async () => {
    if (hints.has(key)) return hints.get(key);
    let page: ClankerAssetPage;
    if (typeof window === "undefined") {
      page = await searchClankerAssets(token, { limit: 1 });
    } else {
      const response = await fetch(`/api/assets?q=${token}&limit=1`, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error("Clanker launch transaction lookup is unavailable");
      page = await response.json();
    }
    rememberClankerLaunchHints(page.assets.filter(row => row.token.toLowerCase() === key));
    return hints.get(key);
  }).finally(() => { pending.delete(key); });
  queue = lookup.then(() => undefined, () => undefined);
  pending.set(key, lookup);
  return lookup;
}
