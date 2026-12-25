export type LaunchSection = "identity" | "assets" | "weights" | "size" | "fees";

export const STAGE_OF: Record<LaunchSection, number> = {
  identity: 0,
  assets: 1,
  weights: 1,
  size: 2,
  fees: 2,
};

export const LAUNCH_STEPS = ["identity", "vault", "economics", "review"] as const;

export function scrollToSection(id: string) {
  const el = typeof document !== "undefined" ? document.getElementById(`launch-${id}`) : null;
  if (el)
    window.scrollTo({
      top: el.getBoundingClientRect().top + window.scrollY - 72,
      behavior: "smooth",
    });
}
