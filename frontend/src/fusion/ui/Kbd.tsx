import type { ReactNode } from "react";

/** A key cap in the look of the app's square buttons. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-grid h-12 min-w-[48px] place-items-center border-2 border-ink bg-accent px-2 font-mono text-base font-black leading-none text-ink shadow-[3px_3px_0_var(--fusion-fg,#F2F0E6)]">
      {children}
    </kbd>
  );
}
