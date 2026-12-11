"use client";
import { FusionMark } from "../Brand";
import { cx } from "./classNames";
import { ACCENT_FILL, R_CTRL } from "./tokens";

/** The Fusion mark on its accent tile: the brand logo shared by Discover and Launch. */
export function BrandTile() {
  return (
    <span
      aria-hidden="true"
      className={cx(
        "grid h-10 w-10 shrink-0 place-items-center",
        R_CTRL,
        ACCENT_FILL,
      )}
    >
      <FusionMark className="h-8 w-8" />
    </span>
  );
}
