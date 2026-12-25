"use client";
import { type ReactNode, useEffect, useState } from "react";
import { FUSION_MOTION_CSS, FusionLoader } from "../Brand";
import { DESIGN_DEFAULTS } from "../design/config";
import { designVars } from "../design/designVars";
import { FUSION_CSS } from "../design/skinCss";
import { BASE_CSS } from "../ui/baseCss";
import { BUTTON_CSS } from "../ui/Button";

type AppLoaderProps = { name: string } & (
  | { state: "loading"; status: string; slow: { status: string; action?: ReactNode } }
  | { state: "failed"; message: string; action: ReactNode }
);

/** How long a wait looks normal before the loader says otherwise. */
const SLOW_AFTER_MS = 8_000;

/** The single full-page startup state: logo, wordmark and one status line. A failure replaces the
 * status with its message and a retry action in the same place, so startup never changes layout.
 * A long wait says so and can offer an action, so the loader never spins without an explanation. */
export function AppLoader(props: AppLoaderProps) {
  const failed = props.state === "failed";
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (failed) return;
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, [failed]);
  return (
    <div
      role={failed ? undefined : "status"}
      aria-live={failed ? undefined : "polite"}
      aria-busy={failed ? undefined : true}
      className="grid min-h-[70vh] place-items-center"
    >
      <div className="flex w-full max-w-[320px] flex-col items-center gap-5 text-center">
        <FusionLoader className="h-36 w-36" />
        <span className="text-3xl font-black uppercase tracking-tight">{props.name}</span>
        {props.state === "failed" ? (
          <>
            <p role="alert" className="text-sm leading-6 text-[#D4D4D4]">
              {props.message}
            </p>
            {props.action}
          </>
        ) : (
          <>
            <span className="font-mono text-xs uppercase tracking-wider text-[#9BA19A]">
              {slow ? props.slow.status : props.status}
            </span>
            {slow ? props.slow.action : null}
          </>
        )}
      </div>
    </div>
  );
}

/** The startup state before the shell exists, in the shell's default skin and content column. */
export function AppLoaderPage(props: AppLoaderProps) {
  return (
    <div
      data-fusion-root=""
      data-skin="fusion"
      style={designVars(DESIGN_DEFAULTS)}
      className="min-h-screen w-full bg-[#050606] text-white"
    >
      <style>{BASE_CSS + "\n" + BUTTON_CSS + "\n" + FUSION_MOTION_CSS + "\n" + FUSION_CSS}</style>
      <div className="mx-auto w-full max-w-[1200px] px-3 pt-4 sm:px-5 lg:pr-20 min-[1360px]:pr-5">
        <AppLoader {...props} />
      </div>
    </div>
  );
}
