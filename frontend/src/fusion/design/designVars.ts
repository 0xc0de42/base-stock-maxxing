import type { CSSProperties } from "react";
import { DESIGN_ACCENTS, DESIGN_BASES, DESIGN_SECONDARIES, type DesignConfig } from "./config";

const GRAIN_LAYER =
  'url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22180%22%20height%3D%22180%22%3E%3Cfilter%20id%3D%22n%22%3E%3CfeTurbulence%20type%3D%22fractalNoise%22%20baseFrequency%3D%22.85%22%20numOctaves%3D%223%22%20stitchTiles%3D%22stitch%22%2F%3E%3CfeColorMatrix%20values%3D%220%200%200%200%20.93%200%200%200%200%20.95%200%200%200%200%20.89%200%200%200%20.1%200%22%2F%3E%3C%2Ffilter%3E%3Crect%20width%3D%22100%25%22%20height%3D%22100%25%22%20filter%3D%22url(%23n)%22%2F%3E%3C%2Fsvg%3E") 0 0 / 180px 180px';

const hexA = (hex: string, alpha: number) =>
  `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${alpha})`;

const mixHex = (a: string, b: string, t: number) => {
  const ch = (hex: string, i: number) =>
    parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2]
    .map((i) =>
      Math.round(ch(a, i) * t + ch(b, i) * (1 - t))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
};

export function designVars(cfg: DesignConfig): CSSProperties {
  const preset = DESIGN_BASES[cfg.base];
  const second = DESIGN_SECONDARIES[cfg.secondary];
  // Bone keeps each base's hand-tuned text tones; other secondaries derive them by mixing into the base.
  const b =
    cfg.secondary === "bone" || !cfg.secondaryText
      ? preset
      : {
          ...preset,
          fg: second,
          fg2: mixHex(second, preset.bg, 0.88),
          muted: mixHex(second, preset.bg, 0.72),
          dim: mixHex(second, preset.bg, 0.6),
        };
  // Lines, panel shadows and secondary stripes always take the secondary colour, even when text stays neutral.
  const line = cfg.secondary === "bone" ? preset.fg : second;
  const accent = DESIGN_ACCENTS[cfg.accent];
  const sx = cfg.light === "tr" || cfg.light === "br" ? -1 : 1; // shadows fall away from the light
  const sy = cfg.light === "bl" || cfg.light === "br" ? -1 : 1;
  const glowAt =
    cfg.glow === "center"
      ? "ellipse 70% 60% at 50% 40%"
      : `ellipse 60% 70% at ${sx < 0 ? "85%" : "15%"} ${sy < 0 ? "105%" : "-5%"}`;
  const stripe =
    cfg.hazardColors === "accent"
      ? accent
      : cfg.hazardColors === "secondary"
        ? line
        : "#FFC53D";
  return {
    "--fusion-on-accent": "#0C0E09",
    "--fusion-radius-sm": `${Math.round(cfg.radius * 0.65)}px`,
    "--fusion-bg": b.bg,
    "--fusion-surface": b.surface,
    "--fusion-surface2": b.surface2,
    "--fusion-track": b.track,
    "--fusion-hover": b.hover,
    "--fusion-fg": b.fg,
    "--fusion-fg2": b.fg2,
    "--fusion-muted": b.muted,
    "--fusion-dim": b.dim,
    "--fusion-ink": "#0C0E09",
    "--fusion-line": line,
    "--fusion-box": hexA(line, 0.22),
    "--fusion-hair": hexA(line, 0.14),
    "--fusion-ctrl": hexA(line, 0.55),
    "--fusion-accent": accent,
    "--fusion-shadow":
      cfg.shadowColor === "accent"
        ? accent
        : cfg.shadowColor === "black"
          ? "#000000"
          : line,
    "--fusion-sh-x": `${sx * cfg.shadow}px`,
    "--fusion-s2x": `${sx * 2}px`,
    "--fusion-s3x": `${sx * 3}px`,
    "--fusion-s6x": `${sx * 6}px`,
    // a lap = 2 long sides + 2 short sides; long sides get 40% of the lap each so the bar keeps an even pace on wide rows
    "--fusion-trace-long": `${Math.round(cfg.traceSpeed * 0.4)}ms`,
    "--fusion-trace-short": `${Math.round(cfg.traceSpeed * 0.1)}ms`,
    "--fusion-trace-scale": String(1 + cfg.traceGrow / 100),
    "--fusion-hover-delay": `${cfg.hoverDelay}ms`,
    "--fusion-trace-shift": `${Math.round(cfg.traceGrow * 4)}px`,
    "--fusion-type": String(cfg.typeScale / 100),
    "--fusion-sh-y": `${sy * cfg.shadow}px`,
    "--fusion-s2y": `${sy * 2}px`,
    "--fusion-s3y": `${sy * 3}px`,
    "--fusion-s6y": `${sy * 6}px`,
    "--fusion-tx-a":
      cfg.textureColors === "tonal"
        ? b.track
        : cfg.textureColors === "secondary"
          ? line
          : cfg.textureColors === "accent"
            ? accent
            : "#FFC53D",
    "--fusion-tx-b": cfg.textureColors === "tonal" ? "transparent" : "#0C0E09",
    "--fusion-sh": `${cfg.shadow}px`,
    "--fusion-bw": `${cfg.border}px`,
    "--fusion-radius": `${cfg.radius}px`,
    "--fusion-tex-o": String(cfg.textureStrength / 100),
    "--fusion-stripe": hexA(b.fg, 0.12),
    "--fusion-after":
      [
        cfg.grainOverlay ? GRAIN_LAYER : "",
        cfg.glow !== "none"
          ? `radial-gradient(${glowAt}, ${hexA(b.fg, (cfg.glowStrength / 100) * 0.3)}, transparent 75%)`
          : "",
      ]
        .filter(Boolean)
        .join(", ") || "none",
    "--fusion-tex-blur": `${cfg.textureBlur}px`,
    "--fusion-grad": `${-cfg.angle}deg`,
    "--fusion-hz-a": stripe,
    "--fusion-hz-b": "#0C0E09",
    "--fusion-hz-soft": hexA(
      cfg.hazardColors === "accent" ? accent : "#FFC53D",
      0.14,
    ),
  } as CSSProperties;
}
