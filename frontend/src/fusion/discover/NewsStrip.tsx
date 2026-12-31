"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "../ui/classNames";

const PIXELS_PER_SECOND = 45;
const TOUCH_RESUME_MS = 2000;

type NewsItem = { key: string; open?: () => void; content: ReactNode };

/** Looping news strip. It moves the native scroll position, so touch, wheel, keyboard
 * and focus scrolling all act on the same viewport as the automatic slide. Hover, keyboard
 * focus and touch pause the slide; with reduced motion the strip stays still. */
export function NewsStrip({ label, labels, items }: { label: string; labels: { updates: string }; items: NewsItem[] }) {
  // Assume reduced motion until the preference is known.
  const [reduced, setReduced] = useState(true);
  const playing = !reduced;
  // The visual copy closes the loop. Without motion it would only repeat entries while scrolling by hand.
  const looped = playing;
  const viewport = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const hovered = useRef(false);
  const focused = useRef(false);
  const touching = useRef(false);
  const resumeAt = useRef(0);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!playing) return;
    let frame = 0,
      last: number | undefined,
      position: number | undefined;
    const step = (now: number) => {
      const element = viewport.current,
        width = group.current?.offsetWidth;
      const elapsed = last === undefined ? 0 : Math.min(now - last, 100);
      last = now;
      if (element && width) {
        if (hovered.current || focused.current || touching.current || now < resumeAt.current) position = undefined;
        else {
          // Browsers round scrollLeft, so keep the fraction here and resync after manual scrolling.
          if (position === undefined || Math.abs(element.scrollLeft - position) > 2) position = element.scrollLeft;
          position = (position + (elapsed * PIXELS_PER_SECOND) / 1000) % width;
          element.scrollLeft = position;
        }
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const release = () => {
    touching.current = false;
    resumeAt.current = performance.now() + TOUCH_RESUME_MS;
  };
  const entries = (copy: boolean) =>
    items.map((item) => (
      <button
        type="button"
        key={item.key}
        disabled={!item.open}
        onClick={item.open}
        tabIndex={copy ? -1 : undefined}
        className="flex min-h-[36px] shrink-0 items-center gap-2 whitespace-nowrap border-r border-white/10 px-4 font-mono text-xs hover:bg-white/[0.03] lg:min-h-0"
      >
        {item.content}
      </button>
    ));

  return (
    <div
      role="region"
      aria-label={label}
      className="flex w-full min-w-0 items-stretch border-b border-white/10 bg-black/40"
    >
      <div
        ref={viewport}
        role="group"
        aria-label={labels.updates}
        tabIndex={0}
        className={cx(
          // One height on desktop, where other bars stick below the strip. A visible scrollbar takes the padding's place.
          "flex min-w-0 flex-1 overflow-x-auto py-1 lg:h-11",
          looped ? "[scrollbar-width:none]" : "[scrollbar-width:thin] lg:py-0",
        )}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") hovered.current = true;
        }}
        onPointerLeave={() => {
          hovered.current = false;
        }}
        onTouchStart={() => {
          touching.current = true;
        }}
        onTouchEnd={release}
        onTouchCancel={release}
        onFocus={(event) => {
          if (!event.target.matches(":focus-visible")) return;
          focused.current = true;
          if (event.target !== event.currentTarget)
            event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) focused.current = false;
        }}
      >
        <div ref={group} className={cx("flex shrink-0 justify-around", looped && "min-w-full")}>
          {entries(false)}
        </div>
        {looped ? (
          <div aria-hidden="true" className="flex min-w-full shrink-0 justify-around">
            {entries(true)}
          </div>
        ) : null}
      </div>
    </div>
  );
}
