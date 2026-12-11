export type LaunchSection = "identity" | "assets" | "weights" | "size" | "fees";

export const STAGE_OF: Record<LaunchSection, number> = {
  identity: 0,
  assets: 1,
  weights: 1,
  size: 2,
  fees: 2,
};

export const LAUNCH_STEPS = ["identity", "vault", "economics", "review"] as const;

export const SECTION_OF_ERROR: Record<string, LaunchSection> = {
  "err.create.names": "identity",
  "err.create.image": "identity",
  "err.create.symbol": "identity",
  "err.create.links": "identity",
  "err.create.assetCount": "assets",
  "err.create.ineligible": "assets",
  "err.create.liveNotConnected": "assets",
  "err.create.weights": "weights",
  "err.create.zeroAmount": "weights",
  "err.create.liquidity": "weights",
  "err.create.amount": "size",
  "err.create.liquidityMin": "size",
  "err.create.poolShares": "size",
  "err.create.seedVsPool": "size",
  "err.create.maxSupply": "size",
  "err.create.tax": "fees",
  "err.create.taxDuration": "fees",
  "err.create.antiFarmer": "fees",
  "err.create.vaultSlot": "fees",
  "err.create.split": "fees",
  "err.create.minStrategy": "fees",
  "err.create.minHold": "fees",
  "err.create.rewardToken": "fees",
};

export function scrollToSection(id: string) {
  const el =
    typeof document !== "undefined"
      ? document.getElementById(`launch-${id}`)
      : null;
  if (el)
    window.scrollTo({
      top: el.getBoundingClientRect().top + window.scrollY - 72,
      behavior: "smooth",
    });
}
