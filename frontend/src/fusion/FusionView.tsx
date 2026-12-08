"use client";
import * as fusionCore from "./core";
import * as fusionConfig from "./config";
import { useFusionSnapshot } from "./useSnapshot";
import type { FusionRuntime } from "./ports";
import { Alert,Button,Input,StatusBadge,TxButton,type TxButtonState } from "@/src/ui";
import {
  Activity,
  ArrowDownUp,
  ArrowLeft,
  ArrowRightLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Compass,
  Eye,
  EyeOff,
  Flame,
  Gift,
  Github,
  Globe,
  ImagePlus,
  Landmark,
  Layers,
  LayoutGrid,
  LayoutList,
  Lock,
  Menu,
  MessageCircle,
  Percent,
  Plus,
  RefreshCw,
  Rocket,
  Send,
  SlidersHorizontal,
  Sparkles,
  Star,
  TrendingUp,
  Twitter,
  Users,
  Wallet,
  X,
  Youtube,
  Zap,
} from "lucide-react";
import { useEffect,useMemo,useRef,useState,type CSSProperties,type ReactNode } from "react";
import { FUSION_MOTION_CSS,FusionLoader,FusionMark } from "./Brand";
const {
  BPS,
  MAX_ASSETS,
  HOUR,
  DAY,
  TWAP_MIN_WINDOW,
  UTC8,
  ZERO_ADDRESS,
  low,
  same,
  toNum,
  nowSeconds,
  parseAmount,
  pctToBps,
  decimalText,
  isUsd,
  assetPrice,
  assetPriceText,
  assetValue,
  taxActive,
  taxEnds,
  backing,
  poolPrice,
  premiumOf,
  quoteMint,
  quoteRedeem,
  sharesForBudget,
  quotePool,
  splitOf,
  twapState,
  accumulationPlan,
  retirementPlan,
  shortAddress,
  defaultForm,
  buildPlan,
  LAUNCH_SIZE_DEFAULT,
  LAUNCH_POOL_DEFAULT,
  FEE_PRESETS,
  linkBad,
  sizeFields
} = fusionCore;
type Address = fusionCore.Address;
type Tab = fusionCore.Tab;
type Group = fusionCore.Group;
type Params = fusionCore.Params;
type Side = fusionCore.Side;
type Route = fusionCore.Route;
type AssetInfo = fusionCore.AssetInfo;
type IndexState = fusionCore.IndexState;
type Activity = fusionCore.Activity;
type Snapshot = fusionCore.Snapshot;
type CreateForm = fusionCore.CreateForm;
type Backend = fusionCore.Backend;
type FeePreset = fusionCore.FeePreset;
type FeeFields = fusionCore.FeeFields;
type LinkKey = fusionCore.LinkKey;
const { APP_MODE } = fusionConfig;

 // MAGIC_DIVIDEND_SELF

const SHADES = [
  "bg-[var(--fusion-accent,#D0FF00)]",
  "bg-[#A6CC00]",
  "bg-[#7D9900]",
  "bg-[#546600]",
  "bg-[#9C85FF]",
  "bg-[#5B31FF]",
  "bg-[#3A1FB0]",
  "bg-[#F0B90B]",
  "bg-[#C9CEC8]",
  "bg-[#2E3800]",
];

const SOLID_RED = "bg-[#D92D3F] text-white hover:bg-[#C42839]";

const SOLID_GREEN = "bg-[#2EBD85] text-[#070808] hover:bg-[#28A877]";

const FILL_RED = {
  "--fusion-fill": "#D92D3F",
  "--fusion-on-fill": "#FFFFFF",
} as CSSProperties;

const FILL_GREEN = {
  "--fusion-fill": "#2EBD85",
  "--fusion-on-fill": "#070808",
} as CSSProperties;

const ACCENT_TEXT = "text-[var(--fusion-accent,#D0FF00)]";

const ACCENT_FILL =
  "bg-[var(--fusion-accent,#D0FF00)] text-[var(--fusion-on-accent,#070808)]";

const ACCENT_BORDER = "border-[var(--fusion-accent,#D0FF00)]";

const R_PANEL = "rounded-[var(--fusion-radius,14px)]";

const R_CTRL = "rounded-[var(--fusion-radius-sm,9px)]";

// Quiet text actions (Save draft, Start over, Cancel): readable, never louder than the step content.
const QUIET_BTN =
  "inline-flex min-h-[44px] items-center gap-1.5 px-2.5 text-[13px] font-semibold sm:px-3 lg:min-h-[36px]";

// Toolbar / filter / scope buttons share one size: 44px touch targets below desktop, compact at lg.
const TOOL_BTN =
  "flex h-11 shrink-0 items-center gap-2 border border-white/15 bg-black/30 px-3 font-mono text-xs font-semibold uppercase tracking-wide hover:border-white/30 disabled:cursor-not-allowed disabled:opacity-50 lg:h-9";

const FUSION_ENV =
  typeof process !== "undefined"
    ? process.env.NEXT_PUBLIC_FUSION_ENV
    : undefined;

const FEATURE_FLAGS = {
  designTools:
    FUSION_ENV !== "production" &&
    (APP_MODE === "placeholder" || APP_MODE === "dev"),
} as const;

const SHOW_DESIGN_PANEL = FEATURE_FLAGS.designTools;

const DESIGN_STORE = "fusion.design.v2";

const DESIGN_TIMING_REV = 9;
 // bump to push new motion defaults over saved knobs
const DESIGN_STORE_V1 = "fusion.design.v1";

// Move local preferences and drafts on first read, without overwriting newer values.
function readFusionStorage(key: string): string | null {
  return window.localStorage.getItem(key);
}

interface DesignConfig {
  base: "olive" | "warm" | "navy" | "purple" | "black";
  accent: "lime" | "launch" | "pink" | "cyan" | "orange";
  secondary:
    | "bone"
    | "parchment"
    | "white"
    | "cream"
    | "concrete"
    | "sage"
    | "lilac"
    | "sky"
    | "peach"
    | "spring"
    | "emerald"
    | "aqua";
  secondaryText: boolean;
  texture:
    | "none"
    | "grain"
    | "rising"
    | "hazard"
    | "hazardV"
    | "candles"
    | "uponly"
    | "coins"
    | "scan"
    | "rocket"
    | "burst"
    | "moon"
    | "pumpgrid";
  textureStrength: number;
  textureColors: "tonal" | "secondary" | "accent" | "caution";
  textureBlur: number;
  glow: "none" | "light" | "center";
  glowStrength: number;
  grainOverlay: boolean;
  angle: number;
  hazardBand: boolean;
  hazardLaunch: boolean;
  hazardTag: boolean;
  hazardColors: "accent" | "secondary" | "caution";
  radius: number;
  border: number;
  shadow: number;
  shadowColor: "accent" | "line" | "black";
  light: "tr" | "tl" | "bl" | "br";
  headings: "expanded" | "plain";
  ticker: boolean;
  typeScale: number;
  progressStyle: "blocks" | "track" | "hatch" | "ticks";
  indexStyle: "slash" | "tag" | "outline" | "rail";
  navStyle: "crumb" | "home" | "sheet";
  rowHover: "lightning" | "trace" | "invert" | "none";
  traceSpeed: number;
  traceGrow: number;
  hoverDelay: number;
}

const DESIGN_DEFAULTS: DesignConfig = {
  base: "olive",
  accent: "lime",
  secondary: "bone",
  secondaryText: true,
  texture: "rocket",
  textureStrength: 30,
  textureColors: "accent",
  textureBlur: 0,
  glow: "none",
  glowStrength: 20,
  grainOverlay: false,
  angle: 45,
  hazardBand: true,
  hazardLaunch: true,
  hazardTag: true,
  hazardColors: "accent",
  radius: 0,
  border: 2,
  shadow: 5,
  shadowColor: "accent",
  light: "tl",
  headings: "expanded",
  ticker: true,
  typeScale: 115,
  progressStyle: "blocks",
  indexStyle: "tag",
  navStyle: "crumb",
  rowHover: "none",
  traceSpeed: 340,
  traceGrow: 1.5,
  hoverDelay: 300,
};

const DESIGN_BASES: Record<
  DesignConfig["base"],
  {
    bg: string;
    surface: string;
    surface2: string;
    track: string;
    hover: string;
    fg: string;
    fg2: string;
    muted: string;
    dim: string;
  }
> = {
  olive: {
    bg: "#0C0E09",
    surface: "#13160F",
    surface2: "#1B1F15",
    track: "#262B1E",
    hover: "#191C13",
    fg: "#EEF1E2",
    fg2: "#D3D7C5",
    muted: "#A2A894",
    dim: "#80866F",
  },
  navy: {
    bg: "#0A0F1E",
    surface: "#111829",
    surface2: "#182136",
    track: "#222C44",
    hover: "#151D31",
    fg: "#E9EEF8",
    fg2: "#CBD3E3",
    muted: "#9AA4BC",
    dim: "#77829C",
  },
  purple: {
    bg: "#120C20",
    surface: "#1A132B",
    surface2: "#221A37",
    track: "#2D2445",
    hover: "#1F1731",
    fg: "#F1ECF8",
    fg2: "#D6CDE4",
    muted: "#A89DBD",
    dim: "#85799C",
  },
  warm: {
    bg: "#1E2014",
    surface: "#26291B",
    surface2: "#2E3122",
    track: "#3A3D2A",
    hover: "#2A2D1E",
    fg: "#EDE8DA",
    fg2: "#D6D1C2",
    muted: "#A9A592",
    dim: "#86836F",
  },
  black: {
    bg: "#050505",
    surface: "#0F0F0F",
    surface2: "#171717",
    track: "#232323",
    hover: "#141414",
    fg: "#EFEFEC",
    fg2: "#D2D2CE",
    muted: "#A0A09C",
    dim: "#7E7E7A",
  },
};

const DESIGN_SECONDARIES: Record<DesignConfig["secondary"], string> = {
  bone: "#EEF1E2",
  parchment: "#EDE8DA",
  white: "#FFFFFF",
  cream: "#F4ECD6",
  concrete: "#C9CED6",
  sage: "#D4E5C8",
  lilac: "#D9CCFF",
  sky: "#C9E9F6",
  peach: "#FFD6B0",
  spring: "#3DF59A",
  emerald: "#22D47A",
  aqua: "#2EF2C8",
};

const DESIGN_ACCENTS: Record<DesignConfig["accent"], string> = {
  lime: "#C8F43C",
  launch: "#C5F82A",
  pink: "#FF3DA8",
  cyan: "#22E4FF",
  orange: "#FF7A1A",
};

type DesignKnob =
  | {
      key: keyof DesignConfig;
      label: string;
      kind: "choice";
      options: Array<[string, string, string?]>;
    }
  | { key: keyof DesignConfig; label: string; kind: "toggle" }
  | {
      key: keyof DesignConfig;
      label: string;
      kind: "range";
      min: number;
      max: number;
      step: number;
      unit: string;
    };

const DESIGN_KNOBS: Array<{ group: string; items: DesignKnob[] }> = [
  {
    group: "Colour",
    items: [
      {
        key: "base",
        label: "Base",
        kind: "choice",
        options: [
          ["olive", "Olive black", "#0C0E09"],
          ["warm", "Warm olive", "#1E2014"],
          ["navy", "Deep navy", "#0A0F1E"],
          ["purple", "Deep purple", "#120C20"],
          ["black", "Pure black", "#050505"],
        ],
      },
      {
        key: "accent",
        label: "Accent",
        kind: "choice",
        options: [
          ["lime", "Lime", "#C8F43C"],
          ["launch", "Launch lime", "#C5F82A"],
          ["pink", "Hot pink", "#FF3DA8"],
          ["cyan", "Electric cyan", "#22E4FF"],
          ["orange", "Rocket orange", "#FF7A1A"],
        ],
      },
      {
        key: "secondary",
        label: "Secondary (30%)",
        kind: "choice",
        options: [
          ["bone", "Bone", "#EEF1E2"],
          ["parchment", "Parchment", "#EDE8DA"],
          ["white", "White", "#FFFFFF"],
          ["cream", "Cream", "#F4ECD6"],
          ["concrete", "Concrete", "#C9CED6"],
          ["sage", "Sage", "#D4E5C8"],
          ["lilac", "Lilac", "#D9CCFF"],
          ["sky", "Sky", "#C9E9F6"],
          ["peach", "Peach", "#FFD6B0"],
          ["spring", "Spring green", "#3DF59A"],
          ["emerald", "Emerald", "#22D47A"],
          ["aqua", "Aqua green", "#2EF2C8"],
        ],
      },
      { key: "secondaryText", label: "Text uses secondary", kind: "toggle" },
    ],
  },
  {
    group: "Background",
    items: [
      {
        key: "texture",
        label: "Background",
        kind: "choice",
        options: [
          ["none", "None"],
          ["grain", "21 Grain"],
          ["rising", "13 Rising stripes"],
          ["hazard", "15 Hazard stripes"],
          ["hazardV", "15 Hazard, vertical"],
          ["candles", "Candle wall"],
          ["uponly", "Up only"],
          ["coins", "Coin rain"],
          ["scan", "Terminal scan ~"],
          ["rocket", "Rocket trail ~"],
          ["burst", "Moon burst"],
          ["moon", "Moon night"],
          ["pumpgrid", "Pump grid ~"],
        ],
      },
      {
        key: "textureColors",
        label: "Texture stripe colours",
        kind: "choice",
        options: [
          ["tonal", "Tonal"],
          ["secondary", "Secondary"],
          ["accent", "Accent"],
          ["caution", "Caution yellow"],
        ],
      },
      {
        key: "textureStrength",
        label: "Texture strength",
        kind: "range",
        min: 0,
        max: 100,
        step: 5,
        unit: "%",
      },
      {
        key: "textureBlur",
        label: "Texture blur",
        kind: "range",
        min: 0,
        max: 24,
        step: 1,
        unit: "px",
      },
      { key: "grainOverlay", label: "Grain on top", kind: "toggle" },
      {
        key: "glow",
        label: "Glow",
        kind: "choice",
        options: [
          ["none", "None"],
          ["light", "From the light"],
          ["center", "26 Center lift"],
        ],
      },
      {
        key: "glowStrength",
        label: "Glow strength",
        kind: "range",
        min: 0,
        max: 100,
        step: 5,
        unit: "%",
      },
      {
        key: "angle",
        label: "Stripe angle",
        kind: "range",
        min: 30,
        max: 45,
        step: 5,
        unit: "°",
      },
    ],
  },
  {
    group: "15 Hazard accents",
    items: [
      { key: "hazardBand", label: "Top band", kind: "toggle" },
      { key: "hazardLaunch", label: "Striped Launch outline", kind: "toggle" },
      { key: "hazardTag", label: "Striped New tag", kind: "toggle" },
      {
        key: "hazardColors",
        label: "Accent stripe colours",
        kind: "choice",
        options: [
          ["accent", "Accent + ink"],
          ["secondary", "Secondary + ink"],
          ["caution", "Caution yellow + ink"],
        ],
      },
    ],
  },
  {
    group: "Shape & light",
    items: [
      {
        key: "light",
        label: "Light from",
        kind: "choice",
        options: [
          ["tr", "Top right (shadow ↙)"],
          ["tl", "Top left (shadow ↘)"],
          ["bl", "Bottom left (shadow ↗)"],
          ["br", "Bottom right (shadow ↖)"],
        ],
      },
      {
        key: "radius",
        label: "Corner radius",
        kind: "range",
        min: 0,
        max: 14,
        step: 1,
        unit: "px",
      },
      {
        key: "border",
        label: "Border",
        kind: "range",
        min: 1,
        max: 3,
        step: 1,
        unit: "px",
      },
      {
        key: "shadow",
        label: "Shadow offset",
        kind: "range",
        min: 0,
        max: 8,
        step: 1,
        unit: "px",
      },
      {
        key: "shadowColor",
        label: "Panel shadow",
        kind: "choice",
        options: [
          ["line", "Secondary"],
          ["black", "Black"],
          ["accent", "Accent"],
        ],
      },
    ],
  },
  {
    group: "Rules",
    items: [
      {
        key: "progressStyle",
        label: "1 · Progress bars",
        kind: "choice",
        options: [
          ["blocks", "1a Blocks"],
          ["track", "1b Track"],
          ["hatch", "1c Hatch"],
          ["ticks", "1d Ticks"],
        ],
      },
      {
        key: "indexStyle",
        label: "2 · Section index",
        kind: "choice",
        options: [
          ["slash", "2a Slash"],
          ["tag", "2b Tag"],
          ["outline", "2c Outline"],
          ["rail", "2d Rail"],
        ],
      },
      {
        key: "navStyle",
        label: "3 · Navigation",
        kind: "choice",
        options: [
          ["crumb", "3a Breadcrumb"],
          ["home", "3b Home button"],
          ["sheet", "3c Token sheet"],
        ],
      },
    ],
  },
  {
    group: "Type & motion",
    items: [
      {
        key: "typeScale",
        label: "Text size",
        kind: "range",
        min: 100,
        max: 140,
        step: 5,
        unit: "%",
      },
      {
        key: "headings",
        label: "Headings",
        kind: "choice",
        options: [
          ["expanded", "Expanded caps"],
          ["plain", "Plain"],
        ],
      },
      { key: "ticker", label: "Trade ticker", kind: "toggle" },
      {
        key: "rowHover",
        label: "Market row hover",
        kind: "choice",
        options: [
          ["lightning", "Lightning"],
          ["trace", "Border trace + grow"],
          ["invert", "Invert to accent"],
          ["none", "None"],
        ],
      },
      {
        key: "traceSpeed",
        label: "Trace lap time",
        kind: "range",
        min: 200,
        max: 1400,
        step: 50,
        unit: "ms",
      },
      {
        key: "hoverDelay",
        label: "Hover delay before trace",
        kind: "range",
        min: 0,
        max: 1500,
        step: 50,
        unit: "ms",
      },
      {
        key: "traceGrow",
        label: "Grow after trace",
        kind: "range",
        min: 0,
        max: 4,
        step: 0.5,
        unit: "%",
      },
    ],
  },
];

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

function designVars(cfg: DesignConfig): CSSProperties {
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

function useDesign(): [DesignConfig, (next: DesignConfig) => void] {
  const [value, setValue] = useState<DesignConfig>(() => {
    if (!SHOW_DESIGN_PANEL) return DESIGN_DEFAULTS;
    try {
      const raw = readFusionStorage(DESIGN_STORE);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved.timingRev !== DESIGN_TIMING_REV)
          Object.assign(saved, {
            traceSpeed: DESIGN_DEFAULTS.traceSpeed,
            hoverDelay: DESIGN_DEFAULTS.hoverDelay,
            typeScale: saved.typeScale ?? DESIGN_DEFAULTS.typeScale,
            rowHover: DESIGN_DEFAULTS.rowHover,
            indexStyle: DESIGN_DEFAULTS.indexStyle,
            // Only move knobs still at the previous default; deliberate tuning is kept.
            textureStrength:
              saved.textureStrength === 50 || saved.textureStrength == null
                ? DESIGN_DEFAULTS.textureStrength
                : saved.textureStrength,
            timingRev: DESIGN_TIMING_REV,
          });
        return { ...DESIGN_DEFAULTS, ...saved };
      }
      const v1 = readFusionStorage(DESIGN_STORE_V1);
      if (v1)
        return {
          ...DESIGN_DEFAULTS,
          ...JSON.parse(v1),
          shadowColor: DESIGN_DEFAULTS.shadowColor,
          glow: DESIGN_DEFAULTS.glow,
          hazardColors: DESIGN_DEFAULTS.hazardColors,
        };
    } catch {
      // storage unavailable: fall back to defaults
    }
    return DESIGN_DEFAULTS;
  });
  const update = (next: DesignConfig) => {
    setValue(next);
    try {
      window.localStorage.setItem(
        DESIGN_STORE,
        JSON.stringify({ ...next, timingRev: DESIGN_TIMING_REV }),
      );
    } catch {
      // storage unavailable: change still applies for this session
    }
  };
  return [value, update];
}

const FUSION_CSS = [
  '@import url("https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..900&family=JetBrains+Mono:wght@400;500;700;800&display=swap");',
  '[data-skin="fusion"]{background:var(--fusion-bg)!important;color:var(--fusion-fg)!important;font-family:"Archivo",system-ui,sans-serif;position:relative;isolation:isolate}',
  '[data-skin="fusion"] .font-mono{font-family:"JetBrains Mono",ui-monospace,monospace!important}',
  '[data-skin="fusion"] [class*="rounded"]{border-radius:var(--fusion-radius)!important}',
  '[data-skin="fusion"] .animate-ping,[data-skin="fusion"] .animate-ping+span{border-radius:999px!important}',
  '[data-skin="fusion"][data-fusion-head="expanded"] h2,[data-skin="fusion"][data-fusion-head="expanded"] h3{text-transform:uppercase;font-stretch:118%;font-weight:800;letter-spacing:.005em}',
  '[data-skin="fusion"] [class~="font-black"]{font-weight:900!important}',
  '[data-skin="fusion"] [class~="uppercase"]{font-family:"JetBrains Mono",ui-monospace,monospace;letter-spacing:.08em!important}',
  '[data-skin="fusion"] header{background:var(--fusion-bg)!important;backdrop-filter:none!important;border-bottom:var(--fusion-bw) solid var(--fusion-line)!important}',
  '[data-skin="fusion"] [class~="bg-[#0A0C0B]"]{background:var(--fusion-surface)!important;color:var(--fusion-fg);border:var(--fusion-bw) solid var(--fusion-line)!important;box-shadow:var(--fusion-sh-x) var(--fusion-sh-y) 0 var(--fusion-shadow)}',
  '[data-skin="fusion"] [class~="text-white"],[data-skin="fusion"] [class~="hover:text-white"]:hover{color:var(--fusion-fg)!important}',
  '[data-skin="fusion"] [class~="text-[#9BA19A]"]{color:var(--fusion-muted)!important}',
  '[data-skin="fusion"] [class~="text-[#7C827C]"]{color:var(--fusion-dim)!important}',
  '[data-skin="fusion"] [class~="text-[#D4D4D4]"]{color:var(--fusion-fg2)!important}',
  '[data-skin="fusion"] [class~="text-[#070808]"]{color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] [class~="text-[var(--fusion-accent,#D0FF00)]"]{color:var(--fusion-accent)!important}',
  '[data-skin="fusion"] [class~="text-[#2EBD85]"]{color:#45D993!important}',
  '[data-skin="fusion"] [class~="text-[#F6465D]"]{color:#FF5C70!important}',
  '[data-skin="fusion"] [class~="text-[#F0B90B]"]{color:#FFC53D!important}',
  '[data-skin="fusion"] [class~="border-white/10"]{border-color:var(--fusion-box)!important}',
  '[data-skin="fusion"] [class~="border-white/[0.06]"],[data-skin="fusion"] [class~="border-white/[0.07]"]{border-color:var(--fusion-hair)!important}',
  '[data-skin="fusion"] [class~="border-white/15"]{border-color:var(--fusion-ctrl)!important}',
  '[data-skin="fusion"] [class~="hover:border-white/25"]:hover,[data-skin="fusion"] [class~="hover:border-white/30"]:hover{border-color:var(--fusion-line)!important}',
  '[data-skin="fusion"] [class~="divide-white/10"]>*,[data-skin="fusion"] [class~="divide-white/[0.06]"]>*{border-color:var(--fusion-hair)!important}',
  '[data-skin="fusion"] [class~="border-[var(--fusion-accent,#D0FF00)]"]{border-color:var(--fusion-line)!important}',
  '[data-skin="fusion"] [class~="bg-black/30"],[data-skin="fusion"] [class~="bg-black/40"],[data-skin="fusion"] [class~="bg-black/50"]{background:var(--fusion-surface2)!important}',
  '[data-skin="fusion"] [class~="bg-white/5"],[data-skin="fusion"] [class~="bg-white/10"]{background:var(--fusion-track)!important}',
  '[data-skin="fusion"] [class~="bg-white/[0.06]"]{background:var(--fusion-hair)!important}',
  '[data-skin="fusion"] [class~="hover:bg-white/[0.03]"]:hover,[data-skin="fusion"] [class~="hover:bg-white/10"]:hover{background:var(--fusion-hover)!important}',
  '[data-skin="fusion"] [role="group"][class~="bg-black/40"]{border:var(--fusion-bw) solid var(--fusion-line)!important}',
  '[data-skin="fusion"] nav [class~="bg-white/[0.08]"]{background:var(--fusion-accent)!important;color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] nav [class~="bg-white/[0.08]"] svg{color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] [class~="bg-[#5B31FF]"]{background:#6A45FF!important}',
  '[data-skin="fusion"] [class~="bg-[#9C85FF]"]{background:#A792FF!important}',
  '[data-skin="fusion"] [class~="bg-[#F0B90B]"]{background:#FFC53D!important}',
  '[data-skin="fusion"] [class~="bg-[#FF6B3D]"]{background:#FF7444!important}',
  '[data-skin="fusion"] [class~="bg-[#3DA9FC]"]{background:#48B2FF!important}',
  '[data-skin="fusion"] [class~="bg-[#C9CEC8]"]{background:#CDD1BF!important}',
  '[data-skin="fusion"] [class~="bg-[#2EBD85]"]:not(#_){background:#3DD68C!important;color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] [class~="bg-[#D92D3F]"]:not(#_){background:#FF4D63!important;color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] span[class~="place-items-center"][class~="font-black"]{outline:var(--fusion-bw) solid var(--fusion-line);outline-offset:calc(var(--fusion-bw) * -1)}',
  '[data-skin="fusion"] span[class~="bg-[var(--fusion-accent,#D0FF00)]"][class~="text-[var(--fusion-on-accent,#070808)]"]{background:var(--fusion-accent)!important;color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] button[class~="bg-[var(--fusion-accent,#D0FF00)]"]:not([aria-pressed]),[data-skin="fusion"] button[class~="bg-[#2EBD85]"]:not([aria-pressed]),[data-skin="fusion"] button[class~="bg-[#D92D3F]"]:not([aria-pressed]){border:var(--fusion-bw) solid var(--fusion-ink)!important;box-shadow:var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-fg);transition:transform .08s,box-shadow .08s}',
  '[data-skin="fusion"] button[class~="bg-[var(--fusion-accent,#D0FF00)]"]:not([aria-pressed]){background:var(--fusion-accent)!important;color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] button[class~="bg-transparent"][class~="border"]{border:var(--fusion-bw) solid var(--fusion-line)!important;box-shadow:var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-shadow)}',
  '[data-skin="fusion"] button:not(:disabled):active{transform:translate(var(--fusion-s3x),var(--fusion-s3y));box-shadow:none!important}',
  '[data-skin="fusion"] button[data-fusion-mega][data-fusion-mega][data-fusion-mega]{border:3px solid var(--fusion-ink)!important;background-color:var(--fusion-accent);box-shadow:calc(var(--fusion-s3x) * 2.67) calc(var(--fusion-s3y) * 2.67) 0 var(--fusion-fg)!important;transition:transform .1s ease-out,box-shadow .1s ease-out}',
  '[data-skin="fusion"] button[data-fusion-mega][data-fusion-mega][data-fusion-mega]:hover{transform:translate(calc(var(--fusion-s3x) * -.67),calc(var(--fusion-s3y) * -.67));box-shadow:calc(var(--fusion-s3x) * 3.33) calc(var(--fusion-s3y) * 3.33) 0 var(--fusion-fg)!important}',
  '[data-skin="fusion"] button[data-fusion-mega][data-fusion-mega][data-fusion-mega]:active{transform:translate(calc(var(--fusion-s3x) * 2.67),calc(var(--fusion-s3y) * 2.67));box-shadow:none!important}',
  '[data-skin="fusion"][data-fusion-launch="on"] button[data-fusion-mega][data-fusion-mega][data-fusion-mega]{border:6px solid transparent!important;background:linear-gradient(var(--fusion-accent),var(--fusion-accent)) padding-box,repeating-linear-gradient(var(--fusion-grad),var(--fusion-hz-a) 0 10px,var(--fusion-hz-b) 10px 20px) border-box!important}',
  '[data-skin="fusion"] [data-fusion-hero] h1{text-transform:uppercase;font-stretch:125%;font-weight:900;letter-spacing:-.01em}',
  '[data-skin="fusion"] [class~="border-[var(--fusion-accent,#D0FF00)]"][class~="text-[var(--fusion-accent,#D0FF00)]"],[data-skin="fusion"] button[aria-pressed="true"]:not([class~="bg-[#2EBD85]"]):not([class~="bg-[#D92D3F]"]){background:var(--fusion-accent)!important;color:var(--fusion-ink)!important;border-color:var(--fusion-accent)!important;box-shadow:none!important}',
  '[data-skin="fusion"] span[class~="bg-[#101400]"]{background:var(--fusion-accent)!important;color:var(--fusion-ink)!important;border-color:var(--fusion-ink)!important}',
  '[data-skin="fusion"] [class~="bg-[#1A1305]"]{background:#2A220B!important;border-color:#FFC53D!important;color:#FFC53D!important}',
  '[data-skin="fusion"] [class~="bg-[#5B31FF]/20"]{background:#1D173F!important;border-color:#C3B5FF!important;color:#C3B5FF!important}',
  '[data-skin="fusion"] [class~="bg-[#F6465D]/10"]{background:#2E1216!important;border-color:#FF9AA6!important;color:#FF9AA6!important}',
  '[data-skin="fusion"] [class~="bg-[#2EBD85]/10"]{background:#0F2A1D!important;border-color:#45D993!important;color:#45D993!important}',
  '[data-skin="fusion"] [class~="bg-[#F0B90B]/10"]{background:#2A220B!important;border:var(--fusion-bw) solid var(--fusion-line)!important;color:var(--fusion-fg)!important}',
  '[data-skin="fusion"] [class~="bg-[#5B31FF]/10"]{background:#1D173F!important;border:var(--fusion-bw) solid var(--fusion-line)!important;color:var(--fusion-fg)!important}',
  '[data-skin="fusion"] input:not([type="range"]){border:var(--fusion-bw) solid var(--fusion-ctrl)!important;background:var(--fusion-surface2)!important;color:var(--fusion-fg)!important}',
  '[data-skin="fusion"] input:not([type="range"]):focus{border-color:var(--fusion-line)!important;box-shadow:var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-accent);outline:none}',
  '[data-skin="fusion"][data-fusion-hover="invert"] li>button[class~="hover:bg-white/[0.03]"]:hover{background:var(--fusion-accent)!important}',
  '[data-skin="fusion"][data-fusion-hover="invert"] li>button[class~="hover:bg-white/[0.03]"]:hover :is(span,p,svg):not([data-sticker]):not([data-sticker] *):not([class~="place-items-center"]){color:var(--fusion-ink)!important}',
  '@property --fusion-t1{syntax:"<percentage>";inherits:false;initial-value:0%}',
  '@property --fusion-t2{syntax:"<percentage>";inherits:false;initial-value:0%}',
  '@property --fusion-t3{syntax:"<percentage>";inherits:false;initial-value:0%}',
  '@property --fusion-t4{syntax:"<percentage>";inherits:false;initial-value:0%}',
  "@keyframes h-zap{0%{opacity:1;filter:drop-shadow(0 0 2px #fff) drop-shadow(0 0 8px var(--fusion-accent))}15%{opacity:.15}30%{opacity:1;filter:drop-shadow(0 0 4px #fff) drop-shadow(0 0 16px var(--fusion-accent))}45%{opacity:.4}60%,100%{opacity:1;filter:drop-shadow(0 0 2px var(--fusion-accent)) drop-shadow(0 0 7px var(--fusion-accent))}}",
  "@keyframes h-jolt{0%{translate:0 0}20%{translate:2px -2px}40%{translate:-2px 1px}60%{translate:1px 1px}80%{translate:-1px 0}100%{translate:0 0}}",
  '[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"],[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]{--fusion-L:var(--fusion-trace-long);--fusion-S:var(--fusion-trace-short);position:relative;z-index:0;transform-origin:left center;transition:transform .18s ease-out 0s,box-shadow .18s ease-out 0s,z-index 0s linear calc(var(--fusion-L) * 2 + var(--fusion-S) * 2)}',
  '[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]{--fusion-L:var(--fusion-trace-long);--fusion-S:var(--fusion-trace-short)}',
  '[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"]:hover,[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]:hover{z-index:2;background:var(--fusion-surface)!important;transform:translateX(var(--fusion-trace-shift)) scale(var(--fusion-trace-scale));box-shadow:var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-shadow);transition:transform .2s cubic-bezier(.3,1.6,.5,1) calc(calc(var(--fusion-L) * 2 + var(--fusion-S) * 2) + var(--fusion-hover-delay)),box-shadow .2s ease-out calc(calc(var(--fusion-L) * 2 + var(--fusion-S) * 2) + var(--fusion-hover-delay)),z-index 0s var(--fusion-hover-delay)}',
  '[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]:hover{animation:h-jolt .22s steps(5,end) calc(calc(var(--fusion-L) * 2 + var(--fusion-S) * 2) + var(--fusion-hover-delay)) 1}',
  '[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"]::after,[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]::after{content:"";position:absolute;inset:0;pointer-events:none;--c:var(--fusion-accent);background:linear-gradient(var(--c),var(--c)) left top/var(--fusion-t1) var(--fusion-bw) no-repeat,linear-gradient(var(--c),var(--c)) right top/var(--fusion-bw) var(--fusion-t2) no-repeat,linear-gradient(var(--c),var(--c)) right bottom/var(--fusion-t3) var(--fusion-bw) no-repeat,linear-gradient(var(--c),var(--c)) left bottom/var(--fusion-bw) var(--fusion-t4) no-repeat;transition:--fusion-t4 var(--fusion-S) linear 0s,--fusion-t3 var(--fusion-L) linear var(--fusion-S),--fusion-t2 var(--fusion-S) linear calc(var(--fusion-S) + var(--fusion-L)),--fusion-t1 var(--fusion-L) linear calc(var(--fusion-S) * 2 + var(--fusion-L))}',
  '[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"]:hover::after,[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]:hover::after{--fusion-t1:100%;--fusion-t2:100%;--fusion-t3:100%;--fusion-t4:100%;transition:--fusion-t1 var(--fusion-L) linear var(--fusion-hover-delay),--fusion-t2 var(--fusion-S) linear calc(var(--fusion-L) + var(--fusion-hover-delay)),--fusion-t3 var(--fusion-L) linear calc(var(--fusion-L) + var(--fusion-S) + var(--fusion-hover-delay)),--fusion-t4 var(--fusion-S) linear calc(var(--fusion-L) * 2 + var(--fusion-S) + var(--fusion-hover-delay))}',
  '[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]::after{background:linear-gradient(90deg,var(--c) 70%,#fff) left top/var(--fusion-t1) var(--fusion-bw) no-repeat,linear-gradient(180deg,var(--c) 40%,#fff) right top/var(--fusion-bw) var(--fusion-t2) no-repeat,linear-gradient(270deg,var(--c) 70%,#fff) right bottom/var(--fusion-t3) var(--fusion-bw) no-repeat,linear-gradient(0deg,var(--c) 40%,#fff) left bottom/var(--fusion-bw) var(--fusion-t4) no-repeat;filter:drop-shadow(0 0 2px var(--fusion-accent)) drop-shadow(0 0 6px var(--fusion-accent))}',
  '[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]:hover::after{animation:h-zap .16s linear calc(calc(var(--fusion-L) * 2 + var(--fusion-S) * 2) + var(--fusion-hover-delay)) 1 both}',
  '@media (prefers-reduced-motion:reduce){[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"],[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"],[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"]:hover,[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]:hover,[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"]::after,[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]::after,[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"]:hover::after,[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]:hover::after{transition:none!important;animation:none!important}[data-skin="fusion"][data-fusion-hover="trace"] li>button[class~="hover:bg-white/[0.03]"]:hover,[data-skin="fusion"][data-fusion-hover="lightning"] li>button[class~="hover:bg-white/[0.03]"]:hover{transform:none}}',
  '[data-skin="fusion"] [data-fusion-tape]{background:var(--fusion-surface)!important;border-bottom:var(--fusion-bw) solid var(--fusion-line)!important}',
  '[data-skin="fusion"] [data-fusion-tape] button{border-color:var(--fusion-hair)!important}',
  '[data-skin="fusion"] [data-sticker]{box-shadow:var(--fusion-s2x) var(--fusion-s2y) 0 var(--fusion-fg)}',
  '[data-skin="fusion"][data-fusion-progress="blocks"] [data-fusion-bar]{gap:3px!important;border-radius:0!important}',
  '[data-skin="fusion"][data-fusion-progress="track"] [data-fusion-bar]{border:2px solid var(--fusion-line)!important;gap:0!important;border-radius:0!important;background:transparent!important;min-height:12px}',
  '[data-skin="fusion"][data-fusion-progress="track"] [data-fusion-bar]>*{border-right:2px solid var(--fusion-bg)}',
  '[data-skin="fusion"][data-fusion-progress="track"] [data-fusion-bar]>*:last-child{border-right:0}',
  '[data-skin="fusion"][data-fusion-progress="hatch"] [data-fusion-bar]{gap:2px!important;border-radius:0!important;background:repeating-linear-gradient(-45deg,var(--fusion-box) 0 2px,transparent 2px 7px)!important}',
  '[data-skin="fusion"][data-fusion-progress="ticks"] [data-fusion-bar]:not([data-fusion-bar-text]){gap:0!important;border-radius:0!important;min-height:12px;background-color:var(--fusion-track)!important;-webkit-mask:repeating-linear-gradient(90deg,#000 0 6px,transparent 6px 8px);mask:repeating-linear-gradient(90deg,#000 0 6px,transparent 6px 8px)}',
  '[data-skin="fusion"][data-fusion-index="tag"] [data-fusion-secno]{display:inline-block;background:var(--fusion-accent);color:var(--fusion-ink)!important;padding:1px 6px;margin-right:10px;font-weight:900}',
  '[data-skin="fusion"][data-fusion-index="outline"] [data-fusion-secno]{font-family:"Archivo",system-ui,sans-serif!important;font-size:2.2em;line-height:.8;font-weight:900;font-stretch:125%;color:transparent!important;-webkit-text-stroke:1.5px var(--fusion-accent);vertical-align:-.12em;margin-right:12px}',
  '[data-skin="fusion"][data-fusion-index="rail"] [data-fusion-secno]{display:inline-block;writing-mode:vertical-rl;transform:rotate(180deg);background:var(--fusion-accent);color:var(--fusion-ink)!important;font-size:10px;line-height:1;padding:6px 3px;margin-right:10px;vertical-align:middle;letter-spacing:.08em}',
  '[data-skin="fusion"]:not([data-fusion-index="slash"]) [data-fusion-slash]{display:none}',
  '[data-skin="fusion"] [data-fusion-side][data-fusion-side][data-fusion-side][data-fusion-side]{background:var(--fusion-accent)!important;color:var(--fusion-ink)!important;border:2px solid var(--fusion-ink)!important;box-shadow:var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-fg)!important}',
  '[data-skin="fusion"] [data-fusion-side][data-fusion-side][data-fusion-side][data-fusion-side]:hover{transform:translate(calc(var(--fusion-s3x) * -.33),calc(var(--fusion-s3y) * -.33))}',
  '[data-skin="fusion"] [data-fusion-side][aria-current="page"][data-fusion-side][data-fusion-side]{outline:2px solid var(--fusion-fg);outline-offset:2px}',
  '[data-skin="fusion"] [class~="text-[10px]"]{font-size:calc(10px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-[11px]"]{font-size:calc(11px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-xs"]{font-size:calc(12px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-sm"]{font-size:calc(14px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-base"]{font-size:calc(16px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-lg"]{font-size:calc(18px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-xl"]{font-size:calc(20px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-2xl"]{font-size:calc(24px * var(--fusion-type))}',
  '[data-skin="fusion"] [class~="text-3xl"]{font-size:calc(30px * var(--fusion-type))}',
  '@media (min-width:640px){[data-skin="fusion"] [class~="sm:text-base"]{font-size:calc(16px * var(--fusion-type))}[data-skin="fusion"] [class~="sm:text-lg"]{font-size:calc(18px * var(--fusion-type))}[data-skin="fusion"] [class~="sm:text-3xl"]{font-size:calc(30px * var(--fusion-type))}[data-skin="fusion"] [class~="sm:text-5xl"]{font-size:calc(48px * var(--fusion-type))}}',
  '[data-skin="fusion"] input,[data-skin="fusion"] textarea{font-size:calc(14px * var(--fusion-type))}',
  '[data-skin="fusion"] button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb]{background:transparent!important;color:var(--fusion-accent)!important;border:2px solid var(--fusion-box)!important;box-shadow:none!important}',
  '[data-skin="fusion"] .group:hover button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb],[data-skin="fusion"] button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb]:focus-visible,[data-skin="fusion"] button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb][data-busy]{background:var(--fusion-accent)!important;color:var(--fusion-ink)!important;border-color:var(--fusion-ink)!important;box-shadow:var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-fg)!important}',
  '@media (hover:none){[data-skin="fusion"] button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb]{background:var(--fusion-accent)!important;color:var(--fusion-ink)!important;border-color:var(--fusion-ink)!important}}',
  '[data-skin="fusion"] .group:hover button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb] [data-qb-word],[data-skin="fusion"] button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb]:focus-visible [data-qb-word]{max-width:4rem;opacity:1}',
  '@media (hover:none){[data-skin="fusion"] button[data-fusion-qb][data-fusion-qb][data-fusion-qb][data-fusion-qb] [data-qb-word]{max-width:4rem;opacity:1}}',
  '[data-skin="fusion"] button[data-fusion-star][data-fusion-star][data-fusion-star][data-fusion-star][data-fusion-star]{background:transparent!important;border:0!important;box-shadow:none!important;transform:translateY(-50%)!important}',
  '[data-skin="fusion"] button[data-fusion-star][data-fusion-star][data-fusion-star][data-fusion-star][aria-pressed="true"]{color:var(--fusion-accent)!important}',
  '[data-skin="fusion"] button[data-fusion-top]{border:var(--fusion-bw) solid var(--fusion-ink)!important;background:var(--fusion-accent)!important;color:var(--fusion-ink)!important;box-shadow:var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-fg)!important}',
  '[data-skin="fusion"] [data-fusion-split]{border-top:var(--fusion-bw) solid var(--fusion-line)!important}',
  '[data-skin="fusion"][data-fusion-tex]::before,[data-skin="fusion"][data-fusion-after]::after{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none}',
  '[data-skin="fusion"][data-fusion-tex]::before{opacity:var(--fusion-tex-o);filter:blur(var(--fusion-tex-blur));inset:calc(var(--fusion-tex-blur) * -2)}',
  '[data-skin="fusion"][data-fusion-tex="grain"]::before{background-image:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22180%22%20height%3D%22180%22%3E%3Cfilter%20id%3D%22n%22%3E%3CfeTurbulence%20type%3D%22fractalNoise%22%20baseFrequency%3D%22.85%22%20numOctaves%3D%223%22%20stitchTiles%3D%22stitch%22%2F%3E%3CfeColorMatrix%20values%3D%220%200%200%200%20.93%200%200%200%200%20.95%200%200%200%200%20.89%200%200%200%20.18%200%22%2F%3E%3C%2Ffilter%3E%3Crect%20width%3D%22100%25%22%20height%3D%22100%25%22%20filter%3D%22url(%23n)%22%2F%3E%3C%2Fsvg%3E");background-size:180px 180px}',
  '[data-skin="fusion"][data-fusion-tex="rising"]::before{background-image:repeating-linear-gradient(var(--fusion-grad),var(--fusion-stripe) 0 1px,transparent 1px 12px)}',
  "@keyframes h-mc-scan{from{background-position:0 0,0 0}to{background-position:0 100%,0 0}}",
  "@keyframes h-mc-speed{to{background-position:220px 22%,200px 40%,340px 62%,160px 80%}}",
  "@keyframes h-mc-drift{to{background-position:16px 16px,32px 32px,32px 32px}}",
  '[data-skin="fusion"][data-fusion-tex="candles"]::before{background-image:linear-gradient(90deg,transparent 0 8px,var(--fusion-accent) 8px 18px,transparent 18px),linear-gradient(90deg,transparent 0 32px,var(--fusion-line) 32px 42px,transparent 42px),linear-gradient(90deg,transparent 0 56px,var(--fusion-accent) 56px 66px,transparent 66px),linear-gradient(90deg,transparent 0 80px,var(--fusion-accent) 80px 90px,transparent 90px),linear-gradient(90deg,transparent 0 104px,var(--fusion-accent) 104px 114px,transparent 114px);background-size:120px 40px,120px 50px,120px 30px,120px 60px,120px 45px;background-repeat:repeat-x;background-position:0 75%,0 55%,0 62%,0 38%,0 20%}',
  '[data-skin="fusion"][data-fusion-tex="uponly"]::before{background-image:linear-gradient(to top right,transparent calc(50% - 3px),var(--fusion-accent) calc(50% - 3px) calc(50% + 3px),transparent calc(50% + 3px)),linear-gradient(var(--fusion-hair) 1px,transparent 1px),linear-gradient(90deg,var(--fusion-hair) 1px,transparent 1px);background-size:100% 100%,24px 24px,24px 24px}',
  '[data-skin="fusion"][data-fusion-tex="coins"]::before{background-image:radial-gradient(circle,var(--fusion-accent) 0 6px,var(--fusion-bg) 6px 8px,var(--fusion-accent) 8px 10px,transparent 10.5px),radial-gradient(circle,var(--fusion-accent) 0 6px,var(--fusion-bg) 6px 8px,var(--fusion-accent) 8px 10px,transparent 10.5px);background-size:48px 48px;background-position:0 0,24px 24px}',
  '[data-skin="fusion"][data-fusion-tex="scan"]::before{background-image:linear-gradient(var(--fusion-accent),var(--fusion-accent)),repeating-linear-gradient(0deg,transparent 0 3px,var(--fusion-hair) 3px 4px);background-size:100% 2px,auto;background-repeat:no-repeat,repeat;animation:h-mc-scan 3s linear infinite}',
  '[data-skin="fusion"][data-fusion-tex="rocket"]::before{inset:-40%;transform:rotate(-25deg);background-image:linear-gradient(90deg,var(--fusion-accent) 0 70px,transparent 70px),linear-gradient(90deg,var(--fusion-line) 0 40px,transparent 40px),linear-gradient(90deg,var(--fusion-line) 0 90px,transparent 90px),linear-gradient(90deg,var(--fusion-accent) 0 30px,transparent 30px);background-size:220px 4px,160px 3px,260px 3px,140px 4px;background-repeat:repeat-x;background-position:0 22%,40px 40%,80px 62%,20px 80%;animation:h-mc-speed 1.4s linear infinite}',
  '[data-skin="fusion"][data-fusion-tex="burst"]::before{background:repeating-conic-gradient(from 0deg at 0 100%,var(--fusion-accent) 0 4deg,transparent 4deg 12deg,var(--fusion-line) 12deg 14deg,transparent 14deg 22deg)}',
  '[data-skin="fusion"][data-fusion-tex="moon"]::before{background-image:radial-gradient(circle at 85% 22%,var(--fusion-line) 0 30px,var(--fusion-bg) 30px 34px,var(--fusion-accent) 34px 37px,transparent 37.5px),radial-gradient(var(--fusion-line) 1px,transparent 1.5px),radial-gradient(var(--fusion-line) 1.5px,transparent 2px),radial-gradient(var(--fusion-accent) 2px,transparent 2.5px);background-size:100% 100%,37px 37px,71px 71px,113px 113px;background-position:0 0,0 0,13px 29px,50px 80px;background-repeat:no-repeat,repeat,repeat,repeat}',
  '[data-skin="fusion"][data-fusion-tex="pumpgrid"]::before{background-image:radial-gradient(var(--fusion-accent) 2px,transparent 2.5px),linear-gradient(var(--fusion-box) 1px,transparent 1px),linear-gradient(90deg,var(--fusion-box) 1px,transparent 1px);background-size:32px 32px;background-position:-16px -16px,0 0,0 0;animation:h-mc-drift 3s linear infinite}',
  '@media (prefers-reduced-motion:reduce){[data-skin="fusion"][data-fusion-tex="scan"]::before,[data-skin="fusion"][data-fusion-tex="rocket"]::before,[data-skin="fusion"][data-fusion-tex="pumpgrid"]::before{animation:none}}',
  '[data-skin="fusion"][data-fusion-tex="hazard"]::before{background-image:repeating-linear-gradient(var(--fusion-grad),var(--fusion-tx-a) 0 38px,var(--fusion-tx-b) 38px 76px)}',
  '[data-skin="fusion"][data-fusion-tex="hazardV"]::before{background-image:repeating-linear-gradient(90deg,var(--fusion-tx-a) 0 38px,var(--fusion-tx-b) 38px 76px)}',
  '[data-skin="fusion"][data-fusion-after]::after{background:var(--fusion-after)}',
  '[data-skin="fusion"] [data-hz-band]{display:none}',
  '[data-skin="fusion"][data-fusion-band="on"] [data-hz-band]{display:block;height:10px;background:repeating-linear-gradient(var(--fusion-grad),var(--fusion-hz-a) 0 10px,var(--fusion-hz-b) 10px 20px);border-bottom:var(--fusion-bw) solid var(--fusion-hz-b)}',
  '[data-skin="fusion"] [data-hz-launch]{--fusion-launch-fill:var(--fusion-accent)}',
  '[data-skin="fusion"] button[data-hz-launch][class~="bg-[#2EBD85]"]{--fusion-launch-fill:#3DD68C}',
  '[data-skin="fusion"] button[data-hz-launch][class~="bg-[#D92D3F]"]{--fusion-launch-fill:#FF4D63}',
  '[data-skin="fusion"] nav [data-hz-launch]{--fusion-launch-fill:var(--fusion-bg)}',
  '[data-skin="fusion"] nav [data-hz-launch][aria-current="page"]{--fusion-launch-fill:var(--fusion-accent)}',
  '[data-skin="fusion"][data-fusion-launch="on"] [data-hz-launch]{border:3px solid transparent!important;background:linear-gradient(var(--fusion-launch-fill),var(--fusion-launch-fill)) padding-box,repeating-linear-gradient(var(--fusion-grad),var(--fusion-hz-a) 0 6px,var(--fusion-hz-b) 6px 12px) border-box!important}',
  '[data-skin="fusion"][data-fusion-tag="on"] [data-sticker="new"]{background:repeating-linear-gradient(var(--fusion-grad),var(--fusion-hz-a) 0 5px,var(--fusion-hz-b) 5px 10px)!important;padding:3px!important}',
  '[data-skin="fusion"][data-fusion-tag="on"] [data-sticker="new"]>span{display:block;background:var(--fusion-hz-b);color:var(--fusion-hz-a);padding:0 5px}',
  '[data-skin="fusion"] [data-fusion-bottom]{background:var(--fusion-surface)!important;border-top:var(--fusion-bw) solid var(--fusion-line)!important}',
  '[data-skin="fusion"] [data-fusion-bottom] [data-fusion-tab][aria-current="page"]{color:var(--fusion-accent)!important}',
].join("\n");

// Fusion button tiers. The template Button/TxButton keep their behaviour (loading, tx states, checker
// semantics) but lose the template's cut-corner chamfer: every vault button is a square-edged block.
//   primary   lime fill, ink border, offset shadow: the one main action in a view
//   secondary outline with offset shadow: alternatives (Back, Clear, Reset)
//   quiet     text action with an underline on hover: utilities (Save draft, Start over, Fusion crumb)
//   fill      trade buttons, buy/sell colour from --fusion-fill
// Big flow actions (hero CTA, Next, Launch market) use the existing data-fusion-mega style.
const BUTTON_CSS = [
  '[data-fusion-root] button[data-fusion-btn],[data-fusion-root] button[data-ui="button"][data-fusion-mega]{clip-path:none!important;border-radius:var(--fusion-radius-sm,0px)!important;transition:transform .08s ease-out,box-shadow .08s ease-out,background-color .12s,color .12s,border-color .12s}',
  '[data-fusion-root] button[data-fusion-btn]::before,[data-fusion-root] button[data-ui="button"][data-fusion-mega]::before{display:none!important}',
  '[data-fusion-root] button[data-fusion-btn]:not([data-fusion-btn="quiet"]){font-family:"JetBrains Mono",ui-monospace,monospace;font-weight:800;letter-spacing:.06em;text-transform:uppercase}',
  '[data-fusion-root] button[data-fusion-btn="primary"][data-fusion-btn][data-fusion-btn]{background:var(--fusion-accent,#D0FF00)!important;color:var(--fusion-ink,#070808)!important;border:var(--fusion-bw,2px) solid var(--fusion-ink,#070808)!important;box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 var(--fusion-fg,#F2F0E6)!important}',
  "[data-fusion-root] button[data-fusion-fill][data-fusion-fill][data-fusion-fill]{background:var(--fusion-fill)!important;color:var(--fusion-on-fill)!important;border:var(--fusion-bw,2px) solid var(--fusion-ink,#070808)!important;box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 var(--fusion-fg,#F2F0E6)!important}",
  '[data-fusion-root] button[data-fusion-btn="secondary"][data-fusion-btn][data-fusion-btn],[data-fusion-root] button[data-fusion-btn="danger"][data-fusion-btn][data-fusion-btn]{background:transparent!important;color:var(--fusion-fg,#F2F0E6)!important;border:var(--fusion-bw,2px) solid var(--fusion-line,#F2F0E6)!important;box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 var(--fusion-shadow,#D0FF00)!important}',
  '[data-fusion-root] button[data-fusion-btn="danger"][data-fusion-btn][data-fusion-btn]{color:#FF9AA6!important;border-color:#F6465D!important;box-shadow:var(--fusion-s3x,3px) var(--fusion-s3y,3px) 0 #F6465D!important}',
  '[data-fusion-root] button:is([data-fusion-btn="primary"],[data-fusion-btn="secondary"],[data-fusion-btn="danger"],[data-fusion-fill]):not(:disabled):hover{transform:translate(-1px,-1px);box-shadow:calc(var(--fusion-s3x,3px) + 1px) calc(var(--fusion-s3y,3px) + 1px) 0 var(--fusion-fg,#F2F0E6)!important}',
  '[data-fusion-root] button[data-fusion-btn="secondary"]:not(:disabled):hover{color:var(--fusion-accent,#D0FF00)!important;border-color:var(--fusion-accent,#D0FF00)!important;box-shadow:calc(var(--fusion-s3x,3px) + 1px) calc(var(--fusion-s3y,3px) + 1px) 0 var(--fusion-accent,#D0FF00)!important}',
  '[data-fusion-root] button:is([data-fusion-btn="primary"],[data-fusion-btn="secondary"],[data-fusion-btn="danger"],[data-fusion-fill]):not(:disabled):active{transform:translate(var(--fusion-s3x,3px),var(--fusion-s3y,3px));box-shadow:none!important}',
  '[data-fusion-root] button[data-fusion-btn="quiet"][data-fusion-btn][data-fusion-btn]{background:transparent!important;border:0!important;box-shadow:none!important;color:#D4D4D4!important;text-decoration:underline;text-decoration-color:transparent;text-decoration-thickness:2px;text-underline-offset:5px}',
  '[data-fusion-root] button[data-fusion-btn="quiet"]:not(:disabled):hover{color:var(--fusion-fg,#FFFFFF)!important;text-decoration-color:var(--fusion-accent,#D0FF00)}',
  '[data-fusion-root] button[data-fusion-btn="quiet"][data-fusion-tone="danger"]:not(:disabled):hover{color:#FF9AA6!important;text-decoration-color:#F6465D}',
  "[data-fusion-root] button:is([data-fusion-btn],[data-fusion-fill]):disabled{opacity:.45;box-shadow:none!important;transform:none!important}",
  '[data-fusion-root] button[data-fusion-btn][aria-busy="true"]:disabled{opacity:1;cursor:progress}',
].join("\n");

// Interaction rules that apply with or without the skin: one visible focus ring, disabled cursor,
// 44px touch targets below desktop, and dev tools lifted above the mobile bottom bar.
const BASE_CSS = [
  '[data-fusion-root] :is(button,a[href],select,textarea,summary,[role="tab"],[tabindex]:not([tabindex="-1"])):focus-visible{outline:2px solid var(--fusion-accent,#D0FF00)!important;outline-offset:2px;box-shadow:0 0 0 4px var(--fusion-bg,#050606)}',
  "[data-fusion-root] input:focus-visible{outline:2px solid var(--fusion-accent,#D0FF00);outline-offset:1px}",
  "[data-fusion-root] [data-fusion-tab]:focus-visible{outline-offset:-4px!important;box-shadow:none}",
  '[data-fusion-root] :is(button,[role="tab"]):disabled{cursor:not-allowed}',
  '@media (max-width:1023.98px){[data-fusion-root] button[data-ui="button"]:not([class*="min-h-"]){min-height:44px}[data-fusion-root] [data-fusion-panel]{bottom:88px!important}}',
  "html:has([data-fusion-root]){scroll-behavior:smooth}",
  "@media (prefers-reduced-motion:reduce){html:has([data-fusion-root]),[data-fusion-root],[data-fusion-root] *{scroll-behavior:auto!important}}",
].join("\n");

// Panel previews: each texture's layer re-applied to a small tile, without the full-screen rotation.
const SWATCH_CSS = FUSION_CSS.split("\n")
  .filter(
    (rule) =>
      rule.startsWith('[data-skin="fusion"][data-fusion-tex="') &&
      rule.includes('"]::before{'),
  )
  .map((rule) =>
    rule
      .replace(
        /^\[data-skin="fusion"\]\[data-fusion-tex="([a-zA-Z]+)"\]::before/,
        '[data-skin="fusion"] [data-fusion-swatch="$1"]',
      )
      .replace("inset:-40%;transform:rotate(-25deg);", ""),
  )
  .join("\n");

// Team-facing tool, hidden in release, so its labels are not translated.
function DesignPanel({
  value,
  onChange,
}: {
  value: DesignConfig;
  onChange: (next: DesignConfig) => void;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showJson, setShowJson] = useState(false);
  const keys = Object.keys(DESIGN_DEFAULTS) as Array<keyof DesignConfig>;
  const changed = keys.filter((key) => value[key] !== DESIGN_DEFAULTS[key]);
  const knobs = DESIGN_KNOBS.flatMap((group) => group.items);
  const set = (key: keyof DesignConfig, next: unknown) =>
    onChange({ ...value, [key]: next } as DesignConfig);
  const show = (key: keyof DesignConfig, v: unknown) => {
    const knob = knobs.find((item) => item.key === key);
    if (!knob) return String(v);
    if (knob.kind === "choice")
      return knob.options.find((option) => option[0] === v)?.[1] ?? String(v);
    if (knob.kind === "toggle") return v ? "On" : "Off";
    return `${v}${knob.unit}`;
  };
  const json = `const DESIGN_DEFAULTS: DesignConfig = ${JSON.stringify(value, null, 2)};`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(json);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setShowJson(true);
    }
  };
  const mono = "'JetBrains Mono', ui-monospace, monospace";
  const chip: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    minHeight: 30,
    padding: "0 8px",
    border: "1.5px solid var(--fusion-ctrl)",
    background: "transparent",
    color: "var(--fusion-fg)",
    fontFamily: mono,
    fontSize: 11,
    cursor: "pointer",
  };
  const action: CSSProperties = {
    flex: 1,
    height: 36,
    border: "2px solid var(--fusion-line)",
    background: "transparent",
    color: "var(--fusion-fg)",
    fontFamily: mono,
    fontSize: 11,
    fontWeight: 800,
    letterSpacing: ".06em",
    cursor: "pointer",
  };
  return (
    <div
      data-fusion-panel=""
      style={{
        position: "fixed",
        left: 12,
        bottom: 12,
        zIndex: 60,
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: 10,
        fontFamily: mono,
      }}
    >
      {open ? (
        <div
          role="dialog"
          aria-label="Design knobs"
          style={{
            width: 340,
            maxWidth: "calc(100vw - 32px)",
            maxHeight: "calc(100vh - 90px)",
            overflowY: "auto",
            background: "var(--fusion-surface)",
            color: "var(--fusion-fg)",
            border: "2px solid var(--fusion-line)",
            boxShadow: "var(--fusion-s6x) var(--fusion-s6y) 0 var(--fusion-shadow)",
          }}
        >
          <div
            style={{
              position: "sticky",
              top: 0,
              zIndex: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "12px 14px",
              background: "var(--fusion-surface)",
              borderBottom: "2px solid var(--fusion-line)",
            }}
          >
            <span
              style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".08em" }}
            >
              DESIGN KNOBS
            </span>
            <span
              style={{
                fontSize: 11,
                color: changed.length ? "var(--fusion-accent)" : "var(--fusion-muted)",
              }}
            >
              {changed.length
                ? `${changed.length} changed`
                : "Shipped defaults"}
            </span>
          </div>
          {DESIGN_KNOBS.map((group) => (
            <div
              key={group.group}
              style={{
                padding: "12px 14px 14px",
                borderBottom: "1px solid var(--fusion-box)",
              }}
            >
              <p
                style={{
                  margin: "0 0 10px",
                  fontSize: 10,
                  fontWeight: 700,
                  letterSpacing: ".12em",
                  textTransform: "uppercase",
                  color: "var(--fusion-dim)",
                }}
              >
                {group.group}
              </p>
              <div style={{ display: "grid", gap: 14 }}>
                {group.items.map((knob) => {
                  const current = value[knob.key];
                  const dirty = current !== DESIGN_DEFAULTS[knob.key];
                  return (
                    <div key={knob.key} style={{ display: "grid", gap: 6 }}>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          fontSize: 12,
                        }}
                      >
                        <span
                          aria-hidden="true"
                          style={{
                            width: 8,
                            height: 8,
                            flex: "none",
                            background: dirty
                              ? "var(--fusion-accent)"
                              : "transparent",
                            border: dirty ? "0" : "1px solid var(--fusion-box)",
                          }}
                        />
                        <span
                          style={{
                            fontFamily: "Archivo, system-ui, sans-serif",
                            fontWeight: 700,
                          }}
                        >
                          {knob.label}
                        </span>
                        <span
                          style={{
                            marginLeft: "auto",
                            fontSize: 11,
                            color: dirty ? "var(--fusion-accent)" : "var(--fusion-muted)",
                          }}
                        >
                          {show(knob.key, current)}
                        </span>
                        {dirty ? (
                          <button
                            type="button"
                            onClick={() =>
                              set(knob.key, DESIGN_DEFAULTS[knob.key])
                            }
                            title={`Reset to ${show(knob.key, DESIGN_DEFAULTS[knob.key])}`}
                            aria-label={`Reset ${knob.label}`}
                            style={{
                              ...chip,
                              minHeight: 22,
                              padding: "0 6px",
                              fontSize: 10,
                            }}
                          >
                            RESET
                          </button>
                        ) : null}
                      </div>
                      {knob.key === "texture" && knob.kind === "choice" ? (
                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                            gap: 6,
                          }}
                        >
                          {knob.options.map(([id, text]) => (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={current === id}
                              onClick={() => set(knob.key, id)}
                              title={text}
                              style={{
                                display: "grid",
                                gap: 4,
                                padding: 3,
                                border:
                                  current === id
                                    ? "2px solid var(--fusion-accent)"
                                    : "1.5px solid var(--fusion-ctrl)",
                                background: "transparent",
                                color: "var(--fusion-fg)",
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              <span
                                aria-hidden="true"
                                data-fusion-swatch={id}
                                style={{
                                  display: "block",
                                  height: 42,
                                  backgroundColor: "var(--fusion-bg)",
                                  overflow: "hidden",
                                }}
                              />
                              <span
                                style={{
                                  fontFamily: mono,
                                  fontSize: 10,
                                  lineHeight: 1.2,
                                  padding: "0 2px 2px",
                                }}
                              >
                                {text}
                              </span>
                            </button>
                          ))}
                        </div>
                      ) : knob.kind === "range" ? (
                        <input
                          type="range"
                          aria-label={knob.label}
                          min={knob.min}
                          max={knob.max}
                          step={knob.step}
                          value={Number(current)}
                          onChange={(event) =>
                            set(knob.key, Number(event.target.value))
                          }
                          style={{
                            width: "100%",
                            accentColor: "var(--fusion-accent)",
                          }}
                        />
                      ) : (
                        <div
                          style={{ display: "flex", flexWrap: "wrap", gap: 4 }}
                        >
                          {(knob.kind === "toggle"
                            ? [
                                [true, "On"],
                                [false, "Off"],
                              ]
                            : (knob.options as Array<
                                [string | boolean, string, string?]
                              >)
                          ).map(([id, text, swatch]) => (
                            <button
                              key={String(id)}
                              type="button"
                              aria-pressed={current === id}
                              onClick={() => set(knob.key, id)}
                              style={chip}
                            >
                              {typeof swatch === "string" ? (
                                <span
                                  aria-hidden="true"
                                  style={{
                                    width: 12,
                                    height: 12,
                                    background: swatch,
                                    border: "1px solid var(--fusion-fg)",
                                  }}
                                />
                              ) : null}
                              {text}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          <div style={{ display: "grid", gap: 10, padding: "12px 14px 14px" }}>
            <p
              style={{
                margin: 0,
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: ".12em",
                color: "var(--fusion-dim)",
              }}
            >
              CHANGES FROM DEFAULTS
            </p>
            {changed.length ? (
              <div style={{ display: "grid", gap: 4, fontSize: 11 }}>
                {changed.map((key) => (
                  <div
                    key={key}
                    style={{ display: "flex", flexWrap: "wrap", gap: 6 }}
                  >
                    <span style={{ color: "var(--fusion-muted)" }}>{key}</span>
                    <span
                      style={{
                        color: "var(--fusion-dim)",
                        textDecoration: "line-through",
                      }}
                    >
                      {show(key, DESIGN_DEFAULTS[key])}
                    </span>
                    <span aria-hidden="true">→</span>
                    <span style={{ color: "var(--fusion-accent)" }}>
                      {show(key, value[key])}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p style={{ margin: 0, fontSize: 11, color: "var(--fusion-muted)" }}>
                None. This is what ships.
              </p>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                onClick={() => void copy()}
                style={{
                  ...action,
                  background: "var(--fusion-accent)",
                  color: "#0C0E09",
                  borderColor: "#0C0E09",
                }}
              >
                {copied ? "COPIED" : "COPY CONFIG"}
              </button>
              <button
                type="button"
                onClick={() => onChange(DESIGN_DEFAULTS)}
                disabled={!changed.length}
                style={{ ...action, opacity: changed.length ? 1 : 0.4 }}
              >
                RESET ALL
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowJson(!showJson)}
              style={{ ...chip, justifyContent: "center" }}
            >
              {showJson ? "HIDE CONFIG" : "SHOW CONFIG"}
            </button>
            {showJson ? (
              <textarea
                readOnly
                value={json}
                aria-label="Design config"
                onFocus={(event) => event.currentTarget.select()}
                style={{
                  width: "100%",
                  minHeight: 180,
                  boxSizing: "border-box",
                  padding: 8,
                  border: "1.5px solid var(--fusion-ctrl)",
                  background: "var(--fusion-surface2)",
                  color: "var(--fusion-fg)",
                  fontFamily: mono,
                  fontSize: 11,
                  lineHeight: 1.45,
                  resize: "vertical",
                }}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        style={{
          height: 40,
          padding: "0 14px",
          background: "var(--fusion-accent)",
          color: "#0C0E09",
          border: "2px solid #0C0E09",
          boxShadow: "var(--fusion-s3x) var(--fusion-s3y) 0 var(--fusion-fg)",
          fontFamily: mono,
          fontSize: 12,
          fontWeight: 800,
          letterSpacing: ".06em",
          cursor: "pointer",
        }}
      >
        {open ? "CLOSE" : "DESIGN"}
        {changed.length ? ` · ${changed.length}` : ""}
      </button>
    </div>
  );
}

interface Format {
  price: (value: number) => string;
  qty: (value: number) => string;
  shares: (value: number) => string;
  pct: (value: number, signed?: boolean) => string;
  big: (value: number) => string;
  usd: (value: number) => string;
  int: (value: number) => string;
  bps: (value: number) => string;
  duration: (seconds: number) => string;
}

interface Ui {
  t: (key: string, params?: Params) => string;
  zh: boolean;
  f: Format;
  upText: string;
  downText: string;
  buyClass: string;
  sellClass: string;
  buyFill: CSSProperties;
  sellFill: CSSProperties;
}

interface WalletView {
  address?: Address;
  isConnected: boolean;
  isWrongNetwork: boolean;
}

// ───────────────────────────── bigint math (mirrors the contracts) ─────────────────────────────

const cx = (...classes: Array<string | false | null | undefined>) =>
  classes.filter(Boolean).join(" ");

// ───────────────────────────── formatting ─────────────────────────────

function createFormat(
  zh: boolean,
  t: (key: string, params?: Params) => string,
): Format {
  const nf = (max: number, min = 0) =>
    new Intl.NumberFormat(zh ? "zh-CN" : "en-US", {
      maximumFractionDigits: max,
      minimumFractionDigits: min,
    });
  const price = (value: number) => {
    if (value >= 1000) return nf(2, 2).format(value);
    if (value >= 1) return nf(4, 2).format(value);
    if (value >= 0.01) return nf(5, 4).format(value);
    return nf(8, 6).format(value);
  };
  const big = (value: number) => {
    const units: Array<[number, string]> = zh
      ? [
          [1e8, t("unit.yi")],
          [1e4, t("unit.wan")],
        ]
      : [
          [1e9, t("unit.b")],
          [1e6, t("unit.m")],
          [1e3, t("unit.k")],
        ];
    for (const [size, unit] of units)
      if (Math.abs(value) >= size)
        return `${nf(2).format(value / size)}${unit}`;
    return nf(2).format(value);
  };
  const sig = (value: number) =>
    new Intl.NumberFormat(zh ? "zh-CN" : "en-US", {
      maximumSignificantDigits: 4,
    }).format(value);
  const qty = (value: number) =>
    value >= 10_000
      ? big(value)
      : value >= 1
        ? nf(4).format(value)
        : sig(value);
  const shares = (value: number) =>
    value >= 10_000
      ? big(value)
      : value >= 1
        ? nf(2, 2).format(value)
        : sig(value);
  const pct = (value: number, signed = true) => {
    const sign = signed && value > 0 ? "+" : value < 0 ? "−" : "";
    return `${sign}${nf(2, 2).format(Math.abs(value) * 100)}%`;
  };
  const duration = (seconds: number) => {
    const s = Math.max(0, Math.floor(seconds));
    if (s >= DAY)
      return t("time.dh", {
        d: Math.floor(s / DAY),
        h: Math.floor((s % DAY) / HOUR),
      });
    if (s >= HOUR)
      return t("time.hm", {
        h: Math.floor(s / HOUR),
        m: Math.floor((s % HOUR) / 60),
      });
    return t("time.m", { m: Math.max(1, Math.ceil(s / 60)) });
  };
  return {
    price,
    qty,
    shares,
    pct,
    big,
    duration,
    usd: (value: number) =>
      `${value >= 10_000 ? big(value) : nf(2, 2).format(value)} ${t("unit.usd")}`,
    int: (value: number) => nf(0).format(value),
    bps: (value: number) => `${nf(2).format(value / 100)}%`,
  };
}

const dateLabel = (seconds: number) => {
  const date = new Date((seconds + UTC8) * 1000);
  return `${String(date.getUTCMonth() + 1).padStart(2, "0")}/${String(date.getUTCDate()).padStart(2, "0")}`;
};

const toneText = (ui: Ui, value: number) =>
  value > 0 ? ui.upText : value < 0 ? ui.downText : "text-[#9BA19A]";

// ───────────────────────────── UI primitives ─────────────────────────────

function Panel({
  children,
  className,
  role,
}: {
  children: ReactNode;
  className?: string;
  role?: string;
}) {
  return (
    <section
      role={role}
      className={cx(
        R_PANEL,
        "border border-white/[0.08] bg-[#0A0C0B] p-4",
        className,
      )}
    >
      {children}
    </section>
  );
}

/** One pattern for page-level loading, error, success and draft feedback. */
function StateNotice({
  tone,
  title,
  body,
  action,
  live = "polite",
}: {
  tone: "info" | "success" | "warning" | "danger";
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  live?: "polite" | "assertive";
}) {
  const Icon = tone === "success" ? Check : tone === "info" ? Clock : X;
  const tones = {
    info: "border-white/20 text-[#D4D4D4]",
    success:
      "border-[var(--fusion-accent,#D0FF00)]/60 text-[var(--fusion-accent,#D0FF00)]",
    warning: "border-[#F0B90B]/60 text-[#F0B90B]",
    danger: "border-[#F6465D]/60 text-[#FF9AA6]",
  };
  return (
    <div
      role={live === "assertive" ? "alert" : "status"}
      data-fusion-notice={tone}
      className={cx(
        R_PANEL,
        "flex flex-col gap-3 border-2 bg-[#0A0C0B] p-4 sm:flex-row sm:items-center sm:justify-between",
        tones[tone],
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <Icon aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0" />
        <div className="min-w-0">
          <p className="text-sm font-bold">{title}</p>
          {body ? (
            <p className="mt-0.5 text-sm leading-6 text-[#9BA19A]">{body}</p>
          ) : null}
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

function SecNo({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      data-fusion-secno=""
      className="mr-1.5 font-mono font-bold text-[#7C827C]"
    >
      <span>{String(n).padStart(2, "0")}</span>
      <span data-fusion-slash=""> /</span>
    </span>
  );
}

function SectionTitle({
  title,
  hint,
  right,
  n,
}: {
  title: string;
  hint?: string;
  right?: ReactNode;
  n?: number;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex min-w-0 items-start gap-2">
        <FusionMark className="mt-0.5 h-5 w-5 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
        <div className="min-w-0">
          <h3 className="text-base font-bold leading-snug">
            {n ? <SecNo n={n} /> : null}
            {title}
          </h3>
          {hint ? (
            <p className="mt-0.5 text-xs leading-5 text-[#9BA19A]">{hint}</p>
          ) : null}
        </div>
      </div>
      {right}
    </div>
  );
}

function Chip({
  children,
  tone = "default",
}: {
  children: ReactNode;
  tone?: "default" | "accent" | "gold" | "violet" | "muted" | "warn";
}) {
  const tones = {
    default: "border-white/15 text-[#D4D4D4]",
    accent: cx(
      "border-[var(--fusion-accent,#D0FF00)]/50 bg-[#101400]",
      ACCENT_TEXT,
    ),
    gold: "border-[#F0B90B]/50 bg-[#1A1305] text-[#F0B90B]",
    violet: "border-[#5B31FF]/70 bg-[#5B31FF]/20 text-[#DCD3FF]",
    muted: "border-white/10 text-[#9BA19A]",
    warn: "border-[#F6465D]/40 bg-[#F6465D]/10 text-[#FF9AA6]",
  };
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 py-0.5 text-xs font-semibold leading-5",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

function StatBox({
  label,
  value,
  valueClass,
  hint,
}: {
  label: string;
  value: ReactNode;
  valueClass?: string;
  hint?: ReactNode;
}) {
  return (
    <div
      className={cx("min-w-0 border border-white/10 bg-black/30 p-3", R_CTRL)}
    >
      <p className="text-xs text-[#9BA19A]">{label}</p>
      <p
        className={cx(
          "mt-1 break-words font-mono text-lg font-bold leading-tight",
          valueClass,
        )}
      >
        {value}
      </p>
      {hint ? (
        <p className="mt-1 text-xs leading-5 text-[#9BA19A]">{hint}</p>
      ) : null}
    </div>
  );
}

function Row({
  label,
  value,
  valueClass,
}: {
  label: ReactNode;
  value: ReactNode;
  valueClass?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3 py-1">
      <dt className="max-w-[58%] shrink-0 text-[#9BA19A]">{label}</dt>
      <dd
        className={cx(
          "min-w-0 flex-1 break-words text-right font-semibold",
          valueClass,
        )}
      >
        {value}
      </dd>
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  small,
}: {
  value: T;
  options: Array<{ id: T; label: string }>;
  onChange: (next: T) => void;
  label: string;
  small?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cx(
        "flex flex-wrap gap-1 border border-white/10 bg-black/40 p-1",
        R_CTRL,
      )}
    >
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className={cx(
            "flex-1 rounded-[calc(var(--fusion-radius-sm,9px)-2px)] font-semibold transition-colors",
            small ? "min-h-[32px] px-2 text-xs" : "min-h-[38px] px-3 text-sm",
            value === option.id
              ? ACCENT_FILL
              : "text-[#D4D4D4] hover:text-white",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Field({
  id,
  label,
  hint,
  suffix,
  value,
  onChange,
  inputMode = "decimal",
  maxLength,
}: {
  id: string;
  label: string;
  hint?: string;
  suffix?: string;
  value: string;
  onChange: (next: string) => void;
  inputMode?: "decimal" | "numeric" | "text";
  maxLength?: number;
}) {
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="text-xs text-[#9BA19A]">
        {label}
      </label>
      <div className="mt-1 flex items-center gap-2">
        <Input
          id={id}
          inputMode={inputMode}
          autoComplete="off"
          value={value}
          maxLength={maxLength}
          onChange={(event) => onChange(event.target.value)}
        />
        {suffix ? (
          <span className="shrink-0 text-sm font-semibold text-[#D4D4D4]">
            {suffix}
          </span>
        ) : null}
      </div>
      {hint ? (
        <p className="mt-1 text-xs leading-5 text-[#9BA19A]">{hint}</p>
      ) : null}
    </div>
  );
}

function assetName(ui: Ui, asset?: AssetInfo) {
  if (!asset) return "—";
  return asset.nameKey ? ui.t(asset.nameKey) : asset.symbol;
}

function assetLongName(ui: Ui, asset: AssetInfo) {
  return asset.name ?? (asset.nameKey ? ui.t(asset.nameKey) : asset.symbol);
}

function indexName(ui: Ui, index: IndexState) {
  return index.nameKey ? ui.t(index.nameKey) : index.name;
}

function BasketBar({ weights }: { weights: number[] }) {
  return (
    <div
      aria-hidden="true"
      data-fusion-bar=""
      className="flex h-2 w-full gap-[3px] overflow-hidden rounded-full"
    >
      {weights.map((weight, i) => (
        <div
          key={i}
          className={SHADES[i % SHADES.length]}
          style={{ width: `${Math.max(weight * 100, 1.5)}%` }}
        />
      ))}
    </div>
  );
}

const MARKET_TONES = [
  { bg: "bg-[#5B31FF]", text: "text-white" },
  { bg: "bg-[var(--fusion-accent,#D0FF00)]", text: "text-[#070808]" },
  { bg: "bg-[#F0B90B]", text: "text-[#070808]" },
  { bg: "bg-[#2EBD85]", text: "text-[#070808]" },
  { bg: "bg-[#9C85FF]", text: "text-[#070808]" },
  { bg: "bg-[#FF6B3D]", text: "text-[#070808]" },
  { bg: "bg-[#3DA9FC]", text: "text-[#070808]" },
];

function marketTone(symbol: string) {
  let hash = 0;
  for (const ch of symbol) hash += ch.charCodeAt(0);
  return MARKET_TONES[hash % MARKET_TONES.length];
}

function TickerMark({ symbol, large }: { symbol: string; large?: boolean }) {
  const long = symbol.length > 4;
  const size = large
    ? long
      ? "h-14 w-14 text-[11px]"
      : "h-14 w-14 text-sm"
    : long
      ? "h-10 w-10 text-[9px]"
      : "h-10 w-10 text-[11px]";
  const tone = marketTone(symbol);
  return (
    <span
      aria-hidden="true"
      className={cx(
        "grid shrink-0 place-items-center px-0.5 font-mono font-black leading-none",
        tone.bg,
        tone.text,
        R_CTRL,
        size,
      )}
    >
      {symbol.slice(0, 7)}
    </span>
  );
}

function Sparkline({
  points,
  className,
}: {
  points?: number[];
  className?: string;
}) {
  if (!points || points.length < 2) return null;
  const w = 72;
  const h = 22;
  const lo = Math.min(...points);
  const span = Math.max(...points) - lo || 1;
  const d = points
    .map(
      (v, i) =>
        `${((i / (points.length - 1)) * w).toFixed(1)},${(h - 1 - ((v - lo) / span) * (h - 2)).toFixed(1)}`,
    )
    .join(" ");
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${w} ${h}`}
      width={w}
      height={h}
      preserveAspectRatio="none"
      className={cx("block overflow-visible", className)}
    >
      <polyline
        points={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="miter"
        strokeLinecap="square"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function Sticker({
  tone,
  children,
}: {
  tone: "new" | "hot" | "you";
  children: ReactNode;
}) {
  const fill =
    tone === "hot"
      ? "bg-[#FF7444]"
      : tone === "you"
        ? "bg-[#EEF1E2]"
        : "bg-[var(--fusion-accent,#D0FF00)]";
  return (
    <span
      data-sticker={tone}
      className={cx(
        "inline-block -rotate-3 border-2 border-[#0C0E09] px-1.5 font-mono text-[10px] font-black uppercase leading-4 tracking-wider text-[#0C0E09] shadow-[2px_2px_0_#EEF1E2]",
        fill,
      )}
    >
      <span>{children}</span>
    </span>
  );
}

function TraderMark({ address }: { address: string }) {
  const tone =
    MARKET_TONES[parseInt(address.slice(2, 4), 16) % MARKET_TONES.length];
  const bits = parseInt(address.slice(-4), 16);
  return (
    <span
      aria-hidden="true"
      className="grid h-7 w-7 shrink-0 grid-cols-3 border border-white/15 bg-black/40"
    >
      {Array.from({ length: 9 }, (_, i) =>
        (bits >> (Math.floor(i / 3) * 2 + (i % 3 === 1 ? 1 : 0))) & 1 ? (
          <span key={i} className={tone.bg} />
        ) : (
          <span key={i} />
        ),
      )}
    </span>
  );
}

function TickerTape({ ctx }: { ctx: Ctx }) {
  const { ui, snap, now } = ctx;
  const trades = snap.indexes
    .flatMap((index) =>
      (index.tape ?? []).map((trade) => ({ ...trade, index })),
    )
    .sort((a, z) => z.at - a.at)
    .slice(0, 24);
  if (trades.length < 4) return null;
  const run = (copy: boolean) =>
    trades.map((trade, i) => (
      <button
        key={i}
        type="button"
        tabIndex={copy ? -1 : undefined}
        onClick={() => ctx.open(trade.index.token)}
        className="flex shrink-0 items-center gap-2 border-r border-white/[0.07] px-4 font-mono text-[11px] leading-5 hover:bg-white/[0.03]"
      >
        <span
          className={cx(
            "font-bold uppercase",
            trade.side === "buy" ? ui.upText : ui.downText,
          )}
        >
          {ui.t(`trade.${trade.side}`)}
        </span>
        <span className="font-bold text-white">{trade.index.symbol}</span>
        <span className="text-[#D4D4D4]">{ui.f.usd(toNum(trade.usd))}</span>
        <span className="text-[#7C827C]">
          {shortAddress(trade.trader)} ·{" "}
          {ui.t("time.ago", { time: ui.f.duration(now - trade.at) })}
        </span>
      </button>
    ));
  return (
    <div
      role="region"
      aria-label={ui.t("tape.label")}
      data-fusion-tape=""
      className="overflow-hidden border-b border-white/[0.07] bg-black/40 py-1.5"
      style={{ "--fusion-tape-dur": `${trades.length * 4}s` } as CSSProperties}
    >
      <style>
        {
          // Keep the animation in CSS, not an inline style: an inline `animation` shorthand resets
          // animation-play-state and beats the hover rule, which is what broke pause-on-hover before.
          "@keyframes ifi-tape{from{transform:translateX(0)}to{transform:translateX(-50%)}}[data-fusion-tape-run]{animation:ifi-tape var(--fusion-tape-dur,96s) linear infinite}[data-fusion-tape]:hover [data-fusion-tape-run],[data-fusion-tape]:focus-within [data-fusion-tape-run]{animation-play-state:paused}@media (prefers-reduced-motion:reduce){[data-fusion-tape-run]{animation:none!important}}"
        }
      </style>
      <div data-fusion-tape-run="" className="flex w-max">
        {run(false)}
        <div aria-hidden="true" className="flex">
          {run(true)}
        </div>
      </div>
    </div>
  );
}

function BuyersStrip({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, now, wallet } = ctx;
  if (!index.tape) return null;
  const buys = index.tape.filter((trade) => trade.side === "buy");
  const day = buys.filter((trade) => now - trade.at < DAY);
  const wallets = new Set(day.map((trade) => low(trade.trader))).size;
  const spent = day.reduce((sum, trade) => sum + trade.usd, 0n);
  return (
    <Panel>
      <SectionTitle
        n={1}
        title={ui.t("buyers.title")}
        hint={ui.t("buyers.hint", {
          n: ui.f.int(wallets),
          usd: ui.f.usd(toNum(spent)),
        })}
      />
      {buys.length === 0 ? (
        <p className="mt-3 text-sm text-[#9BA19A]">{ui.t("buyers.empty")}</p>
      ) : (
        <ul className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-2">
          {buys.slice(0, 12).map((trade, i) => (
            <li
              key={i}
              className={cx(
                "flex shrink-0 items-center gap-2.5 border border-white/10 bg-black/30 px-3 py-2",
                R_CTRL,
              )}
            >
              <TraderMark address={trade.trader} />
              <span className="min-w-0">
                <span className="flex items-center gap-2 font-mono text-sm font-bold">
                  {ui.f.usd(toNum(trade.usd))}
                  {wallet.address && same(trade.trader, wallet.address) ? (
                    <Sticker tone="you">{ui.t("buyers.you")}</Sticker>
                  ) : null}
                </span>
                <span className="block font-mono text-[11px] text-[#7C827C]">
                  {shortAddress(trade.trader)} ·{" "}
                  {ui.t("time.ago", { time: ui.f.duration(now - trade.at) })}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function SplitBar({
  parts,
}: {
  parts: Array<{ bps: number; className: string }>;
}) {
  return (
    <div
      aria-hidden="true"
      data-fusion-bar=""
      className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-full bg-white/5"
    >
      {parts
        .filter((part) => part.bps > 0)
        .map((part, i) => (
          <div
            key={i}
            className={part.className}
            style={{ width: `${part.bps / 100}%` }}
          />
        ))}
    </div>
  );
}

const txBusy = (state: TxButtonState) =>
  [
    "validating",
    "approving",
    "approval_confirming",
    "simulating",
    "writing",
    "confirming",
  ].includes(state);

function txLabel(ui: Ui, state: TxButtonState, idle: string) {
  return state === "idle" || state === "success" || state === "failed"
    ? idle
    : ui.t(`tx.${state}`);
}

// Contract reverts (custom errors and factory reason strings) mapped to readable copy.
const REVERT_COPY: Array<[RegExp, string]> = [
  [/Slippage/, "err.slippage"],
  [/PriceDeviation/, "err.priceDeviation"],
  [/PriceUnavailable/, "err.twapNeeded"],
  [/TradeTooLarge/, "err.tradeTooLarge"],
  [/Inactive/, "err.inactive"],
  [/InvalidAmount/, "err.invalidAmount"],
  [/BalanceMismatch/, "err.balanceMismatch"],
  [/revert/i, "err.reverted"],
];

function errorText(ui: Ui, error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("err.")) return ui.t(message);
  if (/user rejected|denied|rejected the request/i.test(message))
    return ui.t("err.rejected");
  const match = REVERT_COPY.find(([pattern]) => pattern.test(message));
  return ui.t(match ? match[1] : "err.generic");
}

// ───────────────────────────── shared view context ─────────────────────────────

interface Notify {
  success(message: string): void;
  error(message: string): void;
  warning(message: string): void;
  info(message: string): void;
}

interface Ctx {
  ui: Ui;
  snap: Snapshot;
  backend: Backend;
  wallet: WalletView;
  notify: Notify;
  now: number;
  refresh: () => Promise<void>;
  connect: () => void;
  switchNetwork: () => void;
  open: (token: Address) => void;
  navStyle: DesignConfig["navStyle"];
}

function useTx(ctx: Ctx) {
  const [state, setState] = useState<TxButtonState>("idle");
  const run = async (
    action: (onStep: (step: TxButtonState) => void) => Promise<unknown>,
    successKey: string,
    params?: Params,
  ) => {
    if (txBusy(state)) return;
    setState("validating");
    try {
      await action(setState);
      setState("success");
      ctx.notify.success(ctx.ui.t(successKey, params));
      await ctx.refresh();
    } catch (error) {
      setState("failed");
      ctx.notify.error(errorText(ctx.ui, error));
    }
  };
  return { state, run };
}

// ───────────────────────────── discover ─────────────────────────────

type SortKey = "trending" | "growth" | "new" | "mcap" | "change";

const SORTS: SortKey[] = ["trending", "growth", "new", "mcap", "change"];

const SORT_ICONS: Record<SortKey, typeof Flame> = {
  trending: Flame,
  growth: TrendingUp,
  new: Sparkles,
  mcap: Landmark,
  change: Activity,
};

type Scope = "all" | "favorites" | "holdings";

const SCOPES: Scope[] = ["all", "favorites", "holdings"];

type ViewMode = "list" | "grid";

interface MarketFilters {
  age: "any" | "1d" | "7d" | "30d";
  maxTax: number;
  dividends: boolean;
  growing: boolean;
  minVault: number;
  minHolders: number;
  groups: Group[];
}

const QB_AMOUNTS = ["5", "10", "25", "50", "100", "250", "500"];

const QB_SLIPPAGE = ["0.5", "1", "2", "5"];

const QB_KEY = "fusion.quickbuy";

function useQuickBuySettings(): [
  { amount: string; slippage: string },
  (next: { amount: string; slippage: string }) => void,
] {
  const [value, setValue] = useState(() => {
    try {
      return {
        amount: "10",
        slippage: "1",
        ...JSON.parse(readFusionStorage(QB_KEY) ?? "{}"),
      };
    } catch {
      return { amount: "10", slippage: "1" };
    }
  });
  const update = (next: { amount: string; slippage: string }) => {
    setValue(next);
    try {
      window.localStorage.setItem(QB_KEY, JSON.stringify(next));
    } catch {
      /* session only */
    }
  };
  return [value, update];
}

const NO_FILTERS: MarketFilters = {
  age: "any",
  maxTax: 0,
  dividends: false,
  growing: false,
  minVault: 0,
  minHolders: 0,
  groups: [],
};

function FilterRow({
  icon: Icon,
  label,
  children,
}: {
  icon: typeof Flame;
  label: string;
  children: ReactNode;
}) {
  return (
    <div>
      <p className="mb-1.5 flex items-center gap-2 font-mono text-[11px] font-bold uppercase tracking-wider text-[#9BA19A]">
        <Icon aria-hidden="true" className="h-3.5 w-3.5" />
        {label}
      </p>
      {children}
    </div>
  );
}

const marketCap = (index: IndexState) =>
  poolPrice(index) * toNum(index.outstanding);

const MARKETS_PAGE = 20;

function Crumb({
  ctx,
  here,
  onUp,
}: {
  ctx: Ctx;
  here: string;
  onUp: () => void;
}) {
  if (ctx.navStyle !== "crumb") return null;
  return (
    <nav
      aria-label={ctx.ui.t("nav.crumb")}
      className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider"
    >
      <button
        type="button"
        data-fusion-btn="quiet"
        onClick={onUp}
        className="-ml-2 flex min-h-[44px] items-center gap-1.5 px-2 text-[#9BA19A] hover:text-white lg:min-h-[32px]"
      >
        <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5" />
        {ctx.ui.t("app.name")}
      </button>
      <span aria-hidden="true" className="text-[#535946]">
        /
      </span>
      <span aria-current="page" className="truncate">
        {here}
      </span>
    </nav>
  );
}

// Fusion's community channels for the side menu. Replace with the real handles before release.
const FUSION_X_URL = "https://x.com/";

const FUSION_TG_URL = "https://t.me/";

const FAV_KEY = "fusion.favs";

/**
 * Starred markets belong to the wallet. Production: the wallet signs the list and the indexer stores it, so it follows
 * the user across devices. Demo stand-in: the same list kept per address in browser storage.
 */
function useFavorites(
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

const TABLE_COLS =
  "lg:grid-cols-[28px_minmax(0,2.2fr)_112px_repeat(7,minmax(0,1fr))]";

/** Static hero: renders before market data loads so the largest paint never waits on the network. */
function Hero({ ui, onLaunch }: { ui: Ui; onLaunch: () => void }) {
  return (
    <section data-fusion-hero="" className="p-4 sm:p-6">
      <div className="flex min-w-0 flex-col items-start gap-5">
        <span className="flex items-center gap-2.5">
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
          <span className="min-w-0">
            <span className="block text-base font-black leading-tight tracking-tight">
              {ui.t("app.name")}
            </span>
            <span className="block text-[11px] leading-tight text-[#9BA19A]">
              {ui.t("app.tagline")}
            </span>
          </span>
        </span>
        <div>
          <h1 className="text-3xl font-black leading-[0.95] tracking-tight sm:text-5xl">
            {ui.t("hero.title")}
          </h1>
          <p className="mt-3 max-w-[52ch] text-sm leading-6 text-[#9BA19A] sm:text-base">
            {ui.t("hero.body")}
          </p>
        </div>
        <button
          type="button"
          data-hz-launch=""
          data-fusion-mega=""
          onClick={onLaunch}
          className="group flex min-h-[76px] w-full items-center justify-between gap-3 border-[3px] border-[#070808] bg-[var(--fusion-accent,#D0FF00)] px-4 text-left text-[#070808] sm:w-auto sm:min-w-[380px] sm:gap-4 sm:px-6"
        >
          <span className="flex items-center gap-3">
            <Rocket aria-hidden="true" className="h-7 w-7 shrink-0" />
            <span className="text-xl font-black uppercase leading-none tracking-tight min-[375px]:text-2xl sm:text-3xl">
              {ui.t("hero.launch")}
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className="h-8 w-8 shrink-0 transition-transform group-hover:translate-x-1"
          />
        </button>
      </div>
    </section>
  );
}

/** Section 01: community vault totals. Split from the market list so the hero above it stays mounted. */
function DiscoverStats({ ctx }: { ctx: Ctx }) {
  const { ui, snap } = ctx;
  const rows = snap.indexes.map((index) => ({
    index,
    b: backing(snap, index),
    volume: index.volume === undefined ? null : toNum(index.volume),
  }));
  const vaultTotal = rows.reduce((sum, row) => sum + row.b.total, 0);
  const hasVolume = rows.some((row) => row.volume !== null);
  const volumeTotal = rows.reduce((sum, row) => sum + (row.volume ?? 0), 0);
  const byVault = [...rows].sort((a, z) => z.b.total - a.b.total);
  return (
    <section
      data-fusion-split=""
      className="border-t border-white/[0.08] p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-bold">
            <SecNo n={1} />
            {ui.t("discover.vaultTotal")}
          </h2>
          <p
            className={cx(
              "mt-3 break-words font-mono text-3xl font-black leading-none tracking-tight sm:text-5xl",
              ACCENT_TEXT,
            )}
          >
            {ui.f.usd(vaultTotal)}
          </p>
        </div>
        <dl className="flex gap-6">
          <div>
            <dt className="text-xs text-[#9BA19A]">
              {ui.t("discover.markets")}
            </dt>
            <dd className="mt-1 font-mono text-lg font-bold">
              {ui.f.int(rows.length)}
            </dd>
          </div>
          {hasVolume ? (
            <div>
              <dt className="text-xs text-[#9BA19A]">
                {ui.t("discover.volume")}
              </dt>
              <dd className="mt-1 font-mono text-lg font-bold">
                {ui.f.usd(volumeTotal)}
              </dd>
            </div>
          ) : null}
        </dl>
      </div>
      {vaultTotal > 0 ? (
        <div className="mt-5">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-[#7C827C]">
            {ui.t("discover.vaultShare")}
          </p>
          <div
            aria-hidden="true"
            data-fusion-bar=""
            className="mt-2 flex h-3 w-full gap-[2px] overflow-hidden rounded-full"
          >
            {byVault.map((row) => (
              <div
                key={row.index.token}
                className={marketTone(row.index.symbol).bg}
                style={{
                  width: `${Math.max((row.b.total / vaultTotal) * 100, 1)}%`,
                }}
              />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {byVault.slice(0, 6).map((row) => (
              <button
                key={row.index.token}
                type="button"
                onClick={() => ctx.open(row.index.token)}
                className="flex items-center gap-1.5 font-mono text-[11px] text-[#9BA19A] hover:text-white"
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    "h-2 w-2 rounded-[2px]",
                    marketTone(row.index.symbol).bg,
                  )}
                />
                {row.index.symbol} {ui.f.pct(row.b.total / vaultTotal, false)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function DiscoverView({
  ctx,
  onLaunch,
  sectionRef,
}: {
  ctx: Ctx;
  onLaunch: () => void;
  sectionRef?: { current: HTMLElement | null };
}) {
  const { ui, snap, now, wallet } = ctx;
  const [scope, setScope] = useState<Scope>("all");
  const [sort, setSort] = useState<SortKey>("trending");
  const [filters, setFilters] = useState<MarketFilters>(NO_FILTERS);
  const [view, setViewState] = useState<ViewMode>(() => {
    try {
      return readFusionStorage("fusion.view") === "grid"
        ? "grid"
        : "list";
    } catch {
      return "list";
    }
  });
  const setView = (next: ViewMode) => {
    setViewState(next);
    try {
      window.localStorage.setItem("fusion.view", next);
    } catch {
      /* session only */
    }
  };
  const [menu, setMenu] = useState<"sort" | "filter" | "qb" | null>(null);
  const [qb, setQb] = useQuickBuySettings();
  const [buying, setBuying] = useState<string | null>(null);
  const [pendingBuy, setPendingBuy] = useState<Address | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(MARKETS_PAGE);
  const [favs, toggleFavRaw] = useFavorites(
    wallet.isConnected ? wallet.address : undefined,
  );
  // Starring needs a wallet; the first tap connects instead.
  const toggleFav = (token: Address) =>
    wallet.isConnected ? toggleFavRaw(token) : ctx.connect();
  const sentinel = useRef<HTMLLIElement | null>(null);

  const user = wallet.isConnected ? snap.user : undefined;
  const myMarkets = user
    ? snap.indexes.filter((index) => (user.shares[low(index.token)] ?? 0n) > 0n)
        .length
    : 0;
  const rows = snap.indexes.map((index) => ({
    index,
    b: backing(snap, index),
    price: poolPrice(index),
    mcap: marketCap(index),
    volume: index.volume === undefined ? null : toNum(index.volume),
  }));
  const trend = (row: (typeof rows)[number]) =>
    row.volume ?? toNum(row.index.revenue ?? 0n);
  const ageLimit = { any: 0, "1d": DAY, "7d": 7 * DAY, "30d": 30 * DAY }[
    filters.age
  ];
  const passes = (row: (typeof rows)[number]) => {
    const { index } = row;
    if (
      ageLimit &&
      !(index.launchedAt > 0 && now - index.launchedAt < ageLimit)
    )
      return false;
    if (
      filters.maxTax &&
      Math.max(index.cfg.buyTaxBps, index.cfg.sellTaxBps) > filters.maxTax * 100
    )
      return false;
    if (filters.dividends && index.cfg.dividendBps === 0) return false;
    if (filters.growing && !((index.vaultGrowth ?? 0) > 0)) return false;
    if (filters.minVault && row.b.total < filters.minVault) return false;
    if (filters.minHolders && (index.holders ?? 0) < filters.minHolders)
      return false;
    if (
      filters.groups.length &&
      !index.assets.some((asset) =>
        filters.groups.includes(snap.assets[low(asset)]?.group as Group),
      )
    )
      return false;
    return true;
  };
  const scoped = rows.filter(
    (row) => scope !== "favorites" || favs.has(low(row.index.token)),
  );
  const sorted = scoped.filter(passes).sort((a, z) => {
    if (sort === "trending") return trend(z) - trend(a);
    if (sort === "growth")
      return (
        (z.index.vaultGrowth ?? 0) - (a.index.vaultGrowth ?? 0) ||
        z.b.total - a.b.total
      );
    if (sort === "new") return z.index.launchedAt - a.index.launchedAt;
    if (sort === "mcap") return z.mcap - a.mcap;
    return (z.index.change ?? 0) - (a.index.change ?? 0);
  });
  const activeFilters: Array<{
    key: string;
    label: string;
    clear: () => void;
  }> = [
    ...(filters.age !== "any"
      ? [
          {
            key: "age",
            label: ui.t(`filter.age.${filters.age}`),
            clear: () => setFilters({ ...filters, age: "any" }),
          },
        ]
      : []),
    ...(filters.maxTax
      ? [
          {
            key: "tax",
            label: ui.t("filter.taxChip", { n: filters.maxTax }),
            clear: () => setFilters({ ...filters, maxTax: 0 }),
          },
        ]
      : []),
    ...filters.groups.map((group) => ({
      key: `g-${group}`,
      label: ui.t(`group.${group}`),
      clear: () =>
        setFilters({
          ...filters,
          groups: filters.groups.filter((g) => g !== group),
        }),
    })),
    ...(filters.minVault
      ? [
          {
            key: "vault",
            label: ui.t("filter.vaultChip", {
              v: `$${ui.f.big(filters.minVault)}`,
            }),
            clear: () => setFilters({ ...filters, minVault: 0 }),
          },
        ]
      : []),
    ...(filters.minHolders
      ? [
          {
            key: "holders",
            label: ui.t("filter.holdersChip", {
              n: ui.f.int(filters.minHolders),
            }),
            clear: () => setFilters({ ...filters, minHolders: 0 }),
          },
        ]
      : []),
    ...(filters.dividends
      ? [
          {
            key: "div",
            label: ui.t("filter.dividends"),
            clear: () => setFilters({ ...filters, dividends: false }),
          },
        ]
      : []),
    ...(filters.growing
      ? [
          {
            key: "grow",
            label: ui.t("filter.growing"),
            clear: () => setFilters({ ...filters, growing: false }),
          },
        ]
      : []),
  ];

  const filterKey = JSON.stringify(filters);
  useEffect(() => {
    const onScope = (event: Event) => {
      const next = (event as CustomEvent<Scope>).detail;
      setScope(next);
      const el = listRef.current;
      if (el)
        window.scrollTo({
          top: el.getBoundingClientRect().top + window.scrollY - 16,
          behavior: "smooth",
        });
    };
    window.addEventListener("fusion:scope", onScope);
    return () => window.removeEventListener("fusion:scope", onScope);
  }, []);
  // Paged feed. Production: each category is fetched from the indexer page by page, keeping PREFETCH_PAGES ahead of the
  // visible page, and the default categories are fetched at boot so switching tabs or sorts never flashes. Demo: the data
  // is local; categories that weren't prefetched (filter changes, big jumps) show skeleton rows for one simulated fetch.
  const feedKey = `${scope}|${sort}|${filterKey}`;
  const feedCache = useRef<Set<string>>(
    new Set(
      SORTS.flatMap((s) => [
        `all|${s}|${JSON.stringify(NO_FILTERS)}`,
        `favorites|${s}|${JSON.stringify(NO_FILTERS)}`,
      ]),
    ),
  );
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  useEffect(() => {
    if (feedCache.current.has(feedKey)) {
      setLoadingKey(null);
      return;
    }
    setLoadingKey(feedKey);
    const timer = setTimeout(() => {
      feedCache.current.add(feedKey);
      setLoadingKey(null);
    }, 450);
    return () => clearTimeout(timer);
  }, [feedKey]);
  const loading = loadingKey === feedKey;
  const quickBuy = async (index: IndexState) => {
    if (!wallet.isConnected) {
      setPendingBuy(index.token);
      ctx.connect();
      return;
    }
    if (wallet.isWrongNetwork) {
      ctx.switchNetwork();
      return;
    }
    const amount = parseAmount(qb.amount);
    if (amount <= 0n || buying) return;
    const quote = quotePool(snap, index, "buy", amount);
    if (quote.issue) {
      ctx.notify.error(ui.t("qb.failed"));
      return;
    }
    const minOut = (quote.shares * (BPS - BigInt(pctToBps(qb.slippage)))) / BPS;
    setBuying(index.token);
    try {
      // Approval is unlimited and one-time (handled by the backend on the first buy), so later buys are a single tap.
      await ctx.backend.poolTrade(
        index,
        "buy",
        amount,
        minOut,
        () => undefined,
      );
      ctx.notify.success(
        ui.t("qb.bought", {
          shares: ui.f.shares(toNum(quote.shares)),
          ticker: index.symbol,
          usd: ui.f.usd(toNum(amount)),
        }),
      );
      await ctx.refresh();
    } catch (error) {
      ctx.notify.error(errorText(ui, error));
    } finally {
      setBuying(null);
    }
  };
  useEffect(() => {
    if (!pendingBuy || !wallet.isConnected) return;
    const index = snap.indexes.find((item) => same(item.token, pendingBuy));
    setPendingBuy(null);
    if (index) void quickBuy(index);
  }, [wallet.isConnected, pendingBuy]);
  const buyBtn = (index: IndexState, size: "row" | "card") => (
    <button
      type="button"
      data-fusion-qb=""
      disabled={buying === index.token}
      onClick={() => void quickBuy(index)}
      aria-label={ui.t("qb.buyAria", {
        amount: qb.amount,
        ticker: index.symbol,
      })}
      data-busy={buying === index.token ? "" : undefined}
      className={cx(
        "relative z-[3] flex items-center gap-1.5 overflow-hidden whitespace-nowrap border-2 font-mono font-black uppercase transition-[background-color,border-color,color,box-shadow,transform] duration-200",
        size === "row"
          ? "h-9 px-2.5 text-xs"
          : "h-10 w-full justify-center px-3 text-sm group-hover:scale-[1.03]",
      )}
    >
      <Zap aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      {buying === index.token ? (
        <span>{ui.t("qb.buying")}</span>
      ) : (
        <>
          <span
            data-qb-word=""
            className="inline-block max-w-0 overflow-hidden opacity-0 transition-[max-width,opacity] duration-200"
          >
            {ui.t("qb.buyWord")}
          </span>
          <span>{qb.amount}</span>
        </>
      )}
    </button>
  );
  useEffect(() => setVisible(MARKETS_PAGE), [scope, sort, filterKey]);
  const more = scope !== "holdings" && sorted.length > visible;
  useEffect(() => {
    if (!more) return;
    const near = () => {
      const el = sentinel.current;
      return !!el && el.getBoundingClientRect().top < window.innerHeight + 600;
    };
    const grow = () => {
      if (near()) setVisible((v) => v + MARKETS_PAGE);
    };
    // document root = this frame's own viewport, so it also works when embedded in a cross-origin iframe.
    let io: IntersectionObserver | null = null;
    if (sentinel.current && typeof IntersectionObserver !== "undefined") {
      try {
        io = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting))
              setVisible((v) => v + MARKETS_PAGE);
          },
          { root: document, rootMargin: "600px 0px" },
        );
      } catch {
        io = null;
      }
      io?.observe(sentinel.current);
    }
    window.addEventListener("scroll", grow, { passive: true });
    window.addEventListener("resize", grow);
    grow();
    return () => {
      io?.disconnect();
      window.removeEventListener("scroll", grow);
      window.removeEventListener("resize", grow);
    };
  }, [visible, more]);
  // Close the sort / filter popovers on outside click or Escape.
  useEffect(() => {
    if (!menu) return;
    const onDown = (event: MouseEvent) => {
      if (
        toolbarRef.current &&
        !toolbarRef.current.contains(event.target as Node)
      )
        setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);
  const hot = new Set(
    rows
      .filter((row) => (row.volume ?? 0) > 0)
      .sort((a, z) => (z.volume ?? 0) - (a.volume ?? 0))
      .slice(0, 2)
      .map((row) => row.index.token),
  );
  const head = "text-right";
  const SortIcon = SORT_ICONS[sort];
  const star = (index: IndexState, place: string) => (
    <button
      type="button"
      data-fusion-star=""
      aria-pressed={favs.has(low(index.token))}
      aria-label={ui.t(
        favs.has(low(index.token)) ? "discover.unstar" : "discover.star",
        { market: index.symbol },
      )}
      onClick={() => toggleFav(index.token)}
      className={cx(
        "absolute z-[3] grid h-8 w-8 -translate-y-1/2 place-items-center",
        place,
        favs.has(low(index.token))
          ? ACCENT_TEXT
          : "text-[#7C827C] hover:text-white",
      )}
    >
      <Star
        aria-hidden="true"
        className={cx("h-4 w-4", favs.has(low(index.token)) && "fill-current")}
      />
    </button>
  );
  const toolBtn = TOOL_BTN;
  const panel = cx(R_PANEL, "border border-white/[0.08] bg-[#0A0C0B]");
  return (
    <div className={panel}>
      <section
        ref={(el: HTMLElement | null) => {
          listRef.current = el;
          if (sectionRef) sectionRef.current = el;
        }}
        id="markets"
        aria-labelledby="markets-title"
        className="scroll-mt-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-4">
          <h2 id="markets-title" className="text-base font-bold">
            <SecNo n={2} />
            {ui.t("discover.title")}
          </h2>
          <div
            role="group"
            aria-label={ui.t("discover.scopeLabel")}
            className="flex max-w-full flex-wrap gap-1"
          >
            {SCOPES.map((id) => {
              const Icon =
                id === "all" ? Layers : id === "favorites" ? Star : Wallet;
              const needsWallet = id !== "all" && !wallet.isConnected;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={scope === id}
                  onClick={() => setScope(id)}
                  className={cx(toolBtn, scope === id ? "" : "text-[#D4D4D4]")}
                >
                  <Icon
                    aria-hidden="true"
                    className={cx(
                      "h-3.5 w-3.5",
                      id === "favorites" && favs.size
                        ? "fill-current"
                        : undefined,
                    )}
                  />
                  {ui.t(`discover.scope.${id}`)}
                  {id === "favorites" && favs.size ? (
                    <span className="font-bold">{favs.size}</span>
                  ) : null}
                  {id === "holdings" && myMarkets ? (
                    <span className="font-bold">{myMarkets}</span>
                  ) : null}
                  {needsWallet ? (
                    <Lock aria-hidden="true" className="h-3 w-3 opacity-70" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        {scope === "favorites" && !wallet.isConnected ? (
          <div className="mt-3 flex flex-col items-start gap-3 border-t border-white/[0.06] p-4">
            <Star aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
            <h3 className="text-lg font-black">{ui.t("favs.guestTitle")}</h3>
            <p className="text-sm leading-6 text-[#9BA19A]">
              {ui.t("favs.guestBody")}
            </p>
            <Button data-fusion-btn="primary" onClick={ctx.connect}>
              <Wallet aria-hidden="true" className="h-4 w-4" />
              {ui.t("favorites.connect")}
            </Button>
          </div>
        ) : scope === "holdings" ? (
          <div className="mt-3">
            <PortfolioView ctx={ctx} embedded />
          </div>
        ) : (
          <>
            <div
              ref={toolbarRef}
              className="relative mt-3 flex flex-wrap items-center gap-2 px-4"
            >
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={menu === "sort"}
                onClick={() => setMenu(menu === "sort" ? null : "sort")}
                className={toolBtn}
              >
                <ArrowDownUp aria-hidden="true" className="h-3.5 w-3.5" />
                <span className="text-[#9BA19A]">
                  {ui.t("discover.sortBy")}
                </span>
                <SortIcon
                  aria-hidden="true"
                  className={cx("h-3.5 w-3.5", ACCENT_TEXT)}
                />
                {ui.t(`discover.sort.${sort}`)}
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={menu === "filter"}
                onClick={() => setMenu(menu === "filter" ? null : "filter")}
                className={toolBtn}
              >
                <SlidersHorizontal aria-hidden="true" className="h-3.5 w-3.5" />
                {ui.t("discover.filters")}
                {activeFilters.length ? (
                  <span className="grid h-5 min-w-[20px] place-items-center bg-[var(--fusion-accent,#D0FF00)] px-1 text-[11px] font-black text-[#070808]">
                    {activeFilters.length}
                  </span>
                ) : null}
              </button>
              <div
                role="group"
                aria-label={ui.t("discover.view")}
                className="flex h-11 items-center border border-white/15 bg-black/30 lg:h-9"
              >
                <button
                  type="button"
                  aria-pressed={view === "list"}
                  aria-label={ui.t("discover.viewList")}
                  title={ui.t("discover.viewList")}
                  onClick={() => setView("list")}
                  className={cx(
                    "-my-px grid h-11 w-11 place-items-center lg:h-9 lg:w-9",
                    view === "list"
                      ? ACCENT_TEXT
                      : "text-[#9BA19A] hover:text-white",
                  )}
                >
                  <LayoutList aria-hidden="true" className="h-4 w-4" />
                </button>
                <span aria-hidden="true" className="h-4 w-px bg-white/15" />
                <button
                  type="button"
                  aria-pressed={view === "grid"}
                  aria-label={ui.t("discover.viewGrid")}
                  title={ui.t("discover.viewGrid")}
                  onClick={() => setView("grid")}
                  className={cx(
                    "-my-px grid h-11 w-11 place-items-center lg:h-9 lg:w-9",
                    view === "grid"
                      ? ACCENT_TEXT
                      : "text-[#9BA19A] hover:text-white",
                  )}
                >
                  <LayoutGrid aria-hidden="true" className="h-4 w-4" />
                </button>
              </div>
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={menu === "qb"}
                onClick={() => setMenu(menu === "qb" ? null : "qb")}
                className={cx(toolBtn, "border-[var(--fusion-accent,#D0FF00)]")}
              >
                <Zap
                  aria-hidden="true"
                  className={cx("h-3.5 w-3.5", ACCENT_TEXT)}
                />
                {ui.t("qb.label")}
                <span className={ACCENT_TEXT}>{qb.amount} USD</span>
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
              <span className="ml-auto font-mono text-xs text-[#7C827C]">
                {ui.t("discover.count", { n: ui.f.int(sorted.length) })}
              </span>
              {menu === "qb" ? (
                <div
                  role="dialog"
                  aria-label={ui.t("qb.label")}
                  className="absolute right-4 top-full z-30 mt-2 w-[300px] space-y-4 border-2 border-white/80 bg-[#0A0C0B] p-4 shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
                >
                  <FilterRow icon={Zap} label={ui.t("qb.amount")}>
                    <ChipRow
                      label={ui.t("qb.amount")}
                      value={QB_AMOUNTS.includes(qb.amount) ? qb.amount : null}
                      options={QB_AMOUNTS}
                      onChange={(amount) => setQb({ ...qb, amount })}
                    />
                    <label className="mt-2 flex items-center gap-2">
                      <span className="text-xs text-[#9BA19A]">
                        {ui.t("qb.custom")}
                      </span>
                      <Input
                        inputMode="decimal"
                        autoComplete="off"
                        value={qb.amount}
                        onChange={(event: { target: { value: string } }) =>
                          setQb({
                            ...qb,
                            amount: event.target.value.replace(/[^0-9.]/g, ""),
                          })
                        }
                        className="h-9 w-28"
                      />
                      <span className="text-xs font-semibold">USD</span>
                    </label>
                  </FilterRow>
                  <FilterRow icon={Percent} label={ui.t("trade.slippage")}>
                    <ChipRow
                      label={ui.t("trade.slippage")}
                      value={qb.slippage}
                      options={QB_SLIPPAGE}
                      onChange={(slippage) => setQb({ ...qb, slippage })}
                      format={(s) => `${s}%`}
                    />
                  </FilterRow>
                  <p className="text-xs leading-5 text-[#7C827C]">
                    {ui.t("qb.note")}
                  </p>
                </div>
              ) : null}

              {menu === "sort" ? (
                <div
                  role="menu"
                  data-fusion-pop=""
                  className="absolute left-4 top-full z-30 mt-2 w-[240px] border-2 border-white/80 bg-[#0A0C0B] p-1 shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
                >
                  {SORTS.map((key) => {
                    const Icon = SORT_ICONS[key];
                    return (
                      <button
                        key={key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={sort === key}
                        onClick={() => {
                          setSort(key);
                          setMenu(null);
                        }}
                        className={cx(
                          "flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm font-semibold hover:bg-white/[0.06]",
                          sort === key && ACCENT_TEXT,
                        )}
                      >
                        <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
                        <span className="flex-1">
                          {ui.t(`discover.sort.${key}`)}
                        </span>
                        {sort === key ? (
                          <Check aria-hidden="true" className="h-4 w-4" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}

              {menu === "filter" ? (
                <div
                  role="dialog"
                  aria-label={ui.t("discover.filters")}
                  data-fusion-pop=""
                  className="fixed inset-x-0 bottom-0 z-50 max-h-[85vh] overflow-y-auto border-t-2 border-white/80 bg-[#0A0C0B] sm:absolute sm:inset-x-auto sm:bottom-auto sm:left-4 sm:top-full sm:mt-2 sm:w-[400px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
                    <span className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                      <SlidersHorizontal
                        aria-hidden="true"
                        className="h-4 w-4"
                      />
                      {ui.t("discover.filters")}
                    </span>
                    <button
                      type="button"
                      aria-label={ui.t("common.close")}
                      onClick={() => setMenu(null)}
                      className="grid h-8 w-8 place-items-center text-[#9BA19A] hover:text-white"
                    >
                      <X aria-hidden="true" className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="space-y-4 p-4">
                    <FilterRow icon={Clock} label={ui.t("filter.age")}>
                      <ChipRow
                        label={ui.t("filter.age")}
                        value={filters.age}
                        options={
                          ["any", "1d", "7d", "30d"] as MarketFilters["age"][]
                        }
                        onChange={(age) => setFilters({ ...filters, age })}
                        format={(a) => ui.t(`filter.age.${a}`)}
                      />
                    </FilterRow>
                    <FilterRow icon={Percent} label={ui.t("filter.maxTax")}>
                      <ChipRow
                        label={ui.t("filter.maxTax")}
                        value={filters.maxTax}
                        options={[0, 1, 3, 5]}
                        onChange={(maxTax) =>
                          setFilters({ ...filters, maxTax })
                        }
                        format={(n) => (n ? `≤${n}%` : ui.t("filter.any"))}
                      />
                    </FilterRow>
                    <FilterRow icon={Layers} label={ui.t("filter.holds")}>
                      <div className="flex flex-wrap gap-1.5">
                        {GROUPS.map((group) => (
                          <button
                            key={group}
                            type="button"
                            aria-pressed={filters.groups.includes(group)}
                            onClick={() =>
                              setFilters({
                                ...filters,
                                groups: filters.groups.includes(group)
                                  ? filters.groups.filter((g) => g !== group)
                                  : [...filters.groups, group],
                              })
                            }
                            className={cx(
                              "h-9 border border-white/15 px-3 text-sm hover:border-white/30",
                              R_CTRL,
                            )}
                          >
                            {ui.t(`group.${group}`)}
                          </button>
                        ))}
                      </div>
                    </FilterRow>
                    <FilterRow icon={Landmark} label={ui.t("filter.minVault")}>
                      <ChipRow
                        label={ui.t("filter.minVault")}
                        value={filters.minVault}
                        options={[0, 1_000, 10_000, 50_000]}
                        onChange={(minVault) =>
                          setFilters({ ...filters, minVault })
                        }
                        format={(n) =>
                          n ? `$${ui.f.big(n)}+` : ui.t("filter.any")
                        }
                      />
                    </FilterRow>
                    <FilterRow icon={Users} label={ui.t("filter.minHolders")}>
                      <ChipRow
                        label={ui.t("filter.minHolders")}
                        value={filters.minHolders}
                        options={[0, 100, 500, 1_000]}
                        onChange={(minHolders) =>
                          setFilters({ ...filters, minHolders })
                        }
                        format={(n) =>
                          n ? `${ui.f.int(n)}+` : ui.t("filter.any")
                        }
                      />
                    </FilterRow>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <button
                        type="button"
                        aria-pressed={filters.dividends}
                        onClick={() =>
                          setFilters({
                            ...filters,
                            dividends: !filters.dividends,
                          })
                        }
                        className={cx(
                          "flex h-10 items-center gap-2 border border-white/15 px-3 text-sm font-semibold hover:border-white/30",
                          R_CTRL,
                        )}
                      >
                        <Gift aria-hidden="true" className="h-4 w-4" />
                        {ui.t("filter.dividends")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={filters.growing}
                        onClick={() =>
                          setFilters({
                            ...filters,
                            growing: !filters.growing,
                          })
                        }
                        className={cx(
                          "flex h-10 items-center gap-2 border border-white/15 px-3 text-sm font-semibold hover:border-white/30",
                          R_CTRL,
                        )}
                      >
                        <TrendingUp aria-hidden="true" className="h-4 w-4" />
                        {ui.t("filter.growing")}
                      </button>
                    </div>
                  </div>
                  <div className="sticky bottom-0 flex items-center gap-2 border-t border-white/10 bg-[#0A0C0B] px-4 py-3">
                    <Button
                      data-fusion-btn="secondary"
                      variant="outline"
                      disabled={!activeFilters.length}
                      onClick={() => setFilters(NO_FILTERS)}
                    >
                      <RefreshCw aria-hidden="true" className="h-4 w-4" />
                      {ui.t("filter.reset")}
                    </Button>
                    <Button
                      data-fusion-btn="primary"
                      className="flex-1"
                      onClick={() => setMenu(null)}
                    >
                      {ui.t("filter.show", { n: ui.f.int(sorted.length) })}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            {activeFilters.length ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 px-4">
                {activeFilters.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={item.clear}
                    className="flex h-7 items-center gap-1.5 border border-white/15 bg-white/[0.06] pl-2 pr-1.5 font-mono text-[11px] uppercase hover:border-white/30"
                  >
                    {item.label}
                    <X aria-hidden="true" className="h-3 w-3" />
                    <span className="sr-only">{ui.t("filter.remove")}</span>
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setFilters(NO_FILTERS)}
                  className="px-1 font-mono text-[11px] uppercase text-[#9BA19A] underline hover:text-white"
                >
                  {ui.t("filter.clearAll")}
                </button>
              </div>
            ) : null}

            {view === "list" ? (
              <div
                className={cx(
                  "mt-3 hidden gap-3 whitespace-nowrap border-y border-white/[0.06] py-2 pl-11 pr-4 text-[11px] font-semibold uppercase tracking-wide text-[#7C827C] lg:grid",
                  TABLE_COLS,
                )}
              >
                <span>#</span>
                <span>{ui.t("discover.col.market")}</span>
                <span>{ui.t("qb.label")}</span>
                <span className={head}>{ui.t("discover.col.price")}</span>
                <span className={head}>{ui.t("discover.col.change")}</span>
                <span className={head}>{ui.t("discover.col.mcap")}</span>
                <span className={head}>{ui.t("discover.col.vault")}</span>
                <span className={head}>{ui.t("discover.col.growth")}</span>
                <span className={head}>{ui.t("discover.col.volume")}</span>
                <span className={head}>{ui.t("discover.col.holders")}</span>
              </div>
            ) : null}
            {loading ? (
              <ul
                aria-busy="true"
                aria-label={ui.t("discover.loadingMore")}
                className={
                  view === "grid"
                    ? "grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
                    : "mt-2 divide-y divide-white/[0.06] pb-1 lg:mt-0"
                }
              >
                {Array.from({ length: view === "grid" ? 10 : 8 }, (_, i) => (
                  <li
                    key={i}
                    className={
                      view === "grid"
                        ? "border border-white/10"
                        : "flex items-center gap-3 py-3 pl-11 pr-4"
                    }
                  >
                    {view === "grid" ? (
                      <>
                        <span className="block aspect-square w-full animate-pulse bg-white/[0.06]" />
                        <span className="block space-y-2 p-3">
                          <span className="block h-3 w-1/2 animate-pulse bg-white/10" />
                          <span className="block h-3 w-3/4 animate-pulse bg-white/[0.06]" />
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="h-10 w-10 shrink-0 animate-pulse bg-white/10" />
                        <span className="flex-1 space-y-2">
                          <span className="block h-3 w-32 animate-pulse bg-white/10" />
                          <span className="block h-3 w-48 animate-pulse bg-white/[0.06]" />
                        </span>
                        <span className="h-3 w-16 animate-pulse bg-white/10" />
                      </>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
            {!loading && sorted.length === 0 ? (
              scope === "favorites" || activeFilters.length ? (
                <div className="flex flex-col items-start gap-3 px-4 py-6">
                  <p className="text-sm text-[#9BA19A]">
                    {ui.t(
                      scope === "favorites" && !favs.size
                        ? "discover.noFavs"
                        : activeFilters.length
                          ? "discover.noMatchFilters"
                          : "discover.empty",
                    )}
                  </p>
                  {activeFilters.length ? (
                    <Button
                      data-fusion-btn="secondary"
                      variant="outline"
                      onClick={() => setFilters(NO_FILTERS)}
                    >
                      {ui.t("filter.clearAll")}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div
                  data-fusion-empty=""
                  className="m-4 flex flex-col items-start gap-4 border-2 border-dashed border-white/15 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6"
                >
                  <div className="flex items-start gap-3">
                    <Rocket
                      aria-hidden="true"
                      className={cx("mt-0.5 h-6 w-6 shrink-0", ACCENT_TEXT)}
                    />
                    <div>
                      <h3 className="text-lg font-black leading-tight">
                        {ui.t("discover.emptyTitle")}
                      </h3>
                      <p className="mt-1 max-w-[46ch] text-sm leading-6 text-[#9BA19A]">
                        {ui.t("discover.emptyBody")}
                      </p>
                    </div>
                  </div>
                  <Button
                    data-fusion-btn="primary"
                    size="lg"
                    onClick={onLaunch}
                    className="w-full shrink-0 sm:w-auto"
                  >
                    <Rocket aria-hidden="true" className="h-4 w-4" />
                    {ui.t("hero.launch")}
                  </Button>
                </div>
              )
            ) : null}
            <ul
              hidden={loading}
              className={
                view === "grid"
                  ? "grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
                  : "mt-2 divide-y divide-white/[0.06] pb-1 lg:mt-0"
              }
            >
              {sorted
                .slice(0, visible)
                .map(({ index, b, price, mcap, volume }, i) => {
                  const change = index.change ?? 0;
                  const fresh =
                    index.launchedAt > 0 && now - index.launchedAt < 3 * DAY;
                  const tags = (
                    <>
                      {fresh ? (
                        <Sticker tone="new">{ui.t("discover.new")}</Sticker>
                      ) : null}
                      {hot.has(index.token) ? (
                        <Sticker tone="hot">{ui.t("discover.hot")}</Sticker>
                      ) : null}
                    </>
                  );
                  if (view === "grid") {
                    return (
                      <li key={index.token} className="group relative">
                        <button
                          type="button"
                          onClick={() => ctx.open(index.token)}
                          className={cx(
                            "flex h-full w-full flex-col overflow-hidden border border-white/10 text-left transition-colors hover:bg-white/[0.03]",
                            R_CTRL,
                          )}
                        >
                          <TokenAvatar
                            seed={index.token}
                            symbol={index.symbol}
                            src={index.logoURI}
                            size="lg"
                          />
                          <span className="flex flex-1 flex-col gap-1.5 p-3">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-sm font-black">
                                {index.symbol}
                              </span>
                              {tags}
                            </span>
                            <span className="block truncate text-xs text-[#9BA19A]">
                              {indexName(ui, index)}
                            </span>
                            <span className="flex items-baseline justify-between gap-2">
                              <span className="font-mono text-xs">
                                <span className="text-[#7C827C]">
                                  {ui.t("discover.col.mcap")}{" "}
                                </span>
                                <span className="font-bold">
                                  {ui.f.big(mcap)}
                                </span>
                              </span>
                              <span
                                className={cx(
                                  "font-mono text-xs font-bold",
                                  toneText(ui, change),
                                )}
                              >
                                {ui.f.pct(change)}
                              </span>
                            </span>
                            <span className="flex items-baseline justify-between gap-2 font-mono text-[11px]">
                              <span>
                                <span className="text-[#7C827C]">
                                  {ui.t("discover.col.vault")}{" "}
                                </span>
                                <span className={ACCENT_TEXT}>
                                  {ui.f.big(b.total)}
                                </span>
                              </span>
                              <span className="text-[#7C827C]">
                                {index.launchedAt > 0
                                  ? ui.f.duration(now - index.launchedAt)
                                  : ""}
                              </span>
                            </span>
                          </span>
                        </button>
                        {star(index, "right-2 top-6")}
                        <div className="pointer-events-none absolute inset-x-0 top-0 flex aspect-square items-end p-3">
                          <div className="pointer-events-auto w-full translate-y-2 opacity-0 transition-[opacity,transform] duration-200 focus-within:translate-y-0 focus-within:opacity-100 group-hover:translate-y-0 group-hover:opacity-100 [@media(hover:none)]:translate-y-0 [@media(hover:none)]:opacity-100">
                            {buyBtn(index, "card")}
                          </div>
                        </div>
                      </li>
                    );
                  }
                  return (
                    <li
                      key={index.token}
                      className={cx(
                        "group relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3 pl-11 pr-4 transition-colors hover:bg-white/[0.03]",
                        TABLE_COLS,
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => ctx.open(index.token)}
                        aria-label={ui.t("discover.open", {
                          market: index.symbol,
                        })}
                        className="absolute inset-0 z-[1]"
                      />
                      <span
                        className={cx(
                          "hidden font-mono text-xs font-bold lg:block",
                          i < 3 ? ACCENT_TEXT : "text-[#7C827C]",
                        )}
                      >
                        {i + 1}
                      </span>
                      <span className="flex min-w-0 items-center gap-3">
                        <TokenAvatar
                          seed={index.token}
                          symbol={index.symbol}
                          src={index.logoURI}
                          size="sm"
                        />
                        <span className="min-w-0">
                          <span className="flex items-center gap-1.5 overflow-hidden whitespace-nowrap lg:flex-wrap">
                            <span className="text-sm font-bold">
                              {index.symbol}
                            </span>
                            {tags}
                            {index.launchedAt > 0 ? (
                              <span className="hidden font-mono text-[11px] text-[#7C827C] sm:inline">
                                {ui.f.duration(now - index.launchedAt)}
                              </span>
                            ) : null}
                          </span>
                          <span className="block truncate text-xs text-[#9BA19A]">
                            {indexName(ui, index)}
                          </span>
                          <span className="mt-0.5 block truncate font-mono text-[11px] text-[#7C827C] lg:hidden">
                            {ui.t("discover.metaShort", {
                              vault: ui.f.big(b.total),
                            })}
                          </span>
                        </span>
                      </span>
                      <span className="hidden lg:flex">
                        {buyBtn(index, "row")}
                      </span>
                      <span className="flex shrink-0 flex-col items-end gap-1.5 lg:hidden">
                        <span className="flex flex-col items-end font-mono leading-tight">
                          <span className="text-sm font-semibold">
                            {ui.f.price(price)}
                          </span>
                          <span className={cx("text-xs", toneText(ui, change))}>
                            {ui.f.pct(change)}
                          </span>
                        </span>
                        {buyBtn(index, "row")}
                      </span>
                      <span className="hidden text-right font-mono text-sm font-semibold lg:block">
                        {ui.f.price(price)}
                      </span>
                      <span
                        className={cx(
                          "hidden text-right font-mono text-sm lg:block",
                          toneText(ui, change),
                        )}
                      >
                        {ui.f.pct(change)}
                        {index.spark ? (
                          <span className="mt-1 flex justify-end">
                            <Sparkline
                              points={index.spark}
                              className="h-[18px] w-[64px]"
                            />
                          </span>
                        ) : null}
                      </span>
                      <span className="hidden text-right font-mono text-sm lg:block">
                        {ui.f.big(mcap)}
                      </span>
                      <span className="hidden text-right lg:block">
                        <span
                          className={cx(
                            "block font-mono text-sm font-semibold",
                            ACCENT_TEXT,
                          )}
                        >
                          {ui.f.big(b.total)}
                        </span>
                        <span className="mt-1 block">
                          <BasketBar weights={b.weights} />
                        </span>
                      </span>
                      <span
                        className={cx(
                          "hidden text-right font-mono text-sm lg:block",
                          (index.vaultGrowth ?? 0) > 0
                            ? ACCENT_TEXT
                            : "text-[#9BA19A]",
                        )}
                      >
                        {index.vaultGrowth === undefined
                          ? "—"
                          : ui.f.pct(index.vaultGrowth)}
                      </span>
                      <span className="hidden text-right font-mono text-sm lg:block">
                        {volume === null ? "—" : ui.f.big(volume)}
                      </span>
                      <span className="hidden text-right font-mono text-sm text-[#D4D4D4] lg:block">
                        {index.holders ? ui.f.int(index.holders) : "—"}
                      </span>
                      {star(index, "left-2 top-1/2")}
                    </li>
                  );
                })}
              {sorted.length > visible ? (
                <li
                  ref={sentinel}
                  className="col-span-full flex items-center justify-center gap-2 px-4 py-4 font-mono text-xs text-[#7C827C]"
                >
                  <button
                    type="button"
                    onClick={() => setVisible((v) => v + MARKETS_PAGE)}
                    className="flex items-center gap-2 hover:text-white"
                  >
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 animate-pulse bg-[var(--fusion-accent,#D0FF00)]"
                    />
                    {ui.t("discover.loadingMore")}
                  </button>
                </li>
              ) : sorted.length > MARKETS_PAGE ? (
                <li className="col-span-full px-4 py-4 text-center font-mono text-xs text-[#7C827C]">
                  {ui.t("discover.allShown", { n: sorted.length })}
                </li>
              ) : null}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

// ───────────────────────────── trade ─────────────────────────────

function TradePanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, snap, wallet } = ctx;
  const [side, setSide] = useState<Side>("buy");
  const [input, setInput] = useState("100");
  const [slippage, setSlippage] = useState<"0.5" | "1" | "2">("1");
  const [route, setRoute] = useState<Route>("pool");
  const [legsOpen, setLegsOpen] = useState(false);
  const tx = useTx(ctx);
  const slip = BigInt(pctToBps(slippage));
  const amount = parseAmount(input);
  const held = snap.user?.shares[low(index.token)] ?? 0n;
  const usdBalance = snap.user?.usd ?? 0n;
  const vault =
    side === "buy"
      ? quoteMint(
          snap,
          index,
          sharesForBudget(snap, index, (amount * BPS) / (BPS + slip)),
        )
      : quoteRedeem(snap, index, amount);
  const pool = quotePool(snap, index, side, amount);
  const vaultOut = side === "buy" ? vault.shares : vault.usd;
  const poolOut = side === "buy" ? pool.shares : pool.usd;
  const vaultOk = !vault.issue && vaultOut > 0n;
  const poolOk = !pool.issue && poolOut > 0n;
  const out = route === "vault" ? vaultOut : poolOut;
  const ok = route === "vault" ? vaultOk : poolOk;
  const alt: Route = route === "vault" ? "pool" : "vault";
  const altOut = alt === "vault" ? vaultOut : poolOut;
  const altOk = alt === "vault" ? vaultOk : poolOk;
  const gain = altOk && ok ? toNum(altOut) / toNum(out) - 1 : 0;
  const minOut = (out * (BPS - slip)) / BPS;
  const active = taxActive(index, ctx.now);
  const over =
    side === "buy"
      ? amount > usdBalance && !!snap.user
      : amount > held && !!snap.user;
  const issue =
    amount === 0n ? "amount" : route === "vault" ? vault.issue : pool.issue;
  const nav = backing(snap, index).nav;
  const liveBlocked =
    snap.mode === "live" && (route === "pool" || !snap.routerReady);
  const ready = wallet.isConnected && !wallet.isWrongNetwork;
  const fmtOut = (value: bigint) =>
    side === "buy"
      ? `${ui.f.shares(toNum(value))} ${index.symbol}`
      : ui.f.usd(toNum(value));
  const rate =
    side === "buy"
      ? out > 0n
        ? toNum(amount) / toNum(out)
        : 0
      : amount > 0n
        ? toNum(out) / toNum(amount)
        : 0;
  const cta = !wallet.isConnected
    ? ui.t("wallet.connect")
    : wallet.isWrongNetwork
      ? ui.t("wallet.switch")
      : route === "vault"
        ? side === "buy"
          ? ui.t("trade.mintCta", { ticker: index.symbol })
          : ui.t("trade.redeemCta")
        : side === "buy"
          ? ui.t("trade.poolBuyCta", { ticker: index.symbol })
          : ui.t("trade.poolSellCta", { ticker: index.symbol });
  const submit = async () => {
    if (!wallet.isConnected) return ctx.connect();
    if (wallet.isWrongNetwork) return ctx.switchNetwork();
    if (route === "vault" && side === "buy")
      return tx.run(
        (step) => ctx.backend.mint(index, vault.shares, amount, step),
        "toast.minted",
        { shares: ui.f.shares(toNum(vault.shares)), ticker: index.symbol },
      );
    if (route === "vault")
      return tx.run(
        (step) => ctx.backend.redeem(index, amount, minOut, step),
        "toast.redeemed",
        { usd: ui.f.usd(toNum(vault.usd)) },
      );
    return tx.run(
      (step) => ctx.backend.poolTrade(index, side, amount, minOut, step),
      side === "buy" ? "toast.bought" : "toast.sold",
      { ticker: index.symbol },
    );
  };
  const presets =
    side === "buy"
      ? ["50", "100", "500", "1000"]
      : held > 0n
        ? [25n, 50n, 75n, 100n].map((pct) => decimalText((held * pct) / 100n))
        : ["10", "50", "100", "500"];
  const presetLabels =
    side === "buy"
      ? presets
      : held > 0n
        ? ["25%", "50%", "75%", ui.t("trade.max")]
        : presets;
  const detail = (id: Route) => {
    const quote = id === "vault" ? vault : pool;
    if (quote.issue && amount > 0n) return ui.t(`issue.${quote.issue}`);
    if (id === "vault")
      return ui.t(
        side === "buy" ? "route.vaultBuyDetail" : "route.vaultSellDetail",
        { impact: ui.f.pct(vault.impact, false) },
      );
    return ui.t("route.poolDetail", {
      tax: ui.f.bps(
        active
          ? side === "buy"
            ? index.cfg.buyTaxBps
            : index.cfg.sellTaxBps
          : 0,
      ),
      impact: ui.f.pct(Math.max(0, pool.impact), false),
    });
  };
  const switchSide = (next: Side) => {
    setSide(next);
    setInput(
      next === "buy" ? "100" : held > 0n ? decimalText(held / 2n) : "10",
    );
    setRoute("pool");
  };
  return (
    <Panel className="space-y-3">
      <div
        role="group"
        aria-label={ui.t("trade.title")}
        className={cx(
          "grid grid-cols-2 gap-1 border border-white/10 bg-black/40 p-1",
          R_CTRL,
        )}
      >
        {(["buy", "sell"] as Side[]).map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={side === id}
            onClick={() => switchSide(id)}
            className={cx(
              "min-h-[40px] rounded-[calc(var(--fusion-radius-sm,9px)-2px)] text-sm font-bold transition-colors",
              side === id
                ? id === "buy"
                  ? ui.buyClass
                  : ui.sellClass
                : "text-[#D4D4D4] hover:text-white",
            )}
          >
            {ui.t(`trade.${id}`)}
          </button>
        ))}
      </div>
      <div>
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="fusion-trade-amount"
            className="text-xs text-[#9BA19A]"
          >
            {side === "buy"
              ? ui.t("trade.spendLabel")
              : ui.t("trade.sharesLabel")}
          </label>
          {snap.user ? (
            <span className="font-mono text-xs text-[#9BA19A]">
              {ui.t("trade.balance", {
                value:
                  side === "buy"
                    ? ui.f.usd(toNum(usdBalance))
                    : `${ui.f.shares(toNum(held))} ${index.symbol}`,
              })}
            </span>
          ) : null}
        </div>
        <div className="mt-1 flex items-center gap-2">
          <Input
            id="fusion-trade-amount"
            inputMode="decimal"
            autoComplete="off"
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
          <span className="shrink-0 text-sm font-semibold">
            {side === "buy" ? ui.t("unit.usd") : index.symbol}
          </span>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-2">
        {presets.map((value, i) => (
          <button
            key={i}
            type="button"
            onClick={() => setInput(value)}
            className={cx(
              "min-h-[36px] border font-mono text-xs font-semibold",
              R_CTRL,
              value === input
                ? cx(ACCENT_BORDER, ACCENT_TEXT)
                : "border-white/15 text-[#D4D4D4] hover:border-white/30",
            )}
          >
            {presetLabels[i]}
          </button>
        ))}
      </div>
      <div className={cx("border border-white/10 bg-black/40 p-3", R_CTRL)}>
        <div className="flex items-center justify-between gap-2 text-xs text-[#9BA19A]">
          <span>{ui.t("trade.receive")}</span>
          <span className="font-semibold text-[#D4D4D4]">
            {ui.t(`route.${route}`)}
          </span>
        </div>
        <p className="mt-1 break-words font-mono text-xl font-bold">
          {ok ? `≈ ${fmtOut(out)}` : "—"}
        </p>
        <p className="mt-0.5 text-xs leading-5 text-[#9BA19A]">
          {detail(route)}
        </p>
      </div>
      <button
        type="button"
        onClick={() => setRoute(alt)}
        className={cx(
          "flex w-full items-center justify-between gap-3 border border-dashed px-3 py-2 text-left transition-colors",
          R_CTRL,
          gain > 0.001
            ? ACCENT_BORDER
            : "border-white/15 hover:border-white/30",
        )}
      >
        <span className="min-w-0">
          <span className="block text-xs font-semibold">
            {ui.t(
              alt === "vault" ? `route.alt.vault.${side}` : "route.alt.pool",
              { value: altOk ? fmtOut(altOut) : "—" },
            )}
          </span>
          <span className="block text-[11px] leading-4 text-[#9BA19A]">
            {detail(alt)}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {gain > 0.001 ? (
            <Chip tone="accent">
              {ui.t("route.better", { pct: ui.f.pct(gain, false) })}
            </Chip>
          ) : null}
          <ArrowRightLeft
            aria-hidden="true"
            className="h-4 w-4 text-[#9BA19A]"
          />
        </span>
      </button>
      <dl className="text-sm">
        <Row
          label={
            side === "buy" ? ui.t("trade.rateBuy") : ui.t("trade.rateSell")
          }
          value={rate > 0 ? ui.f.price(rate) : "—"}
        />
        <Row label={ui.t("trade.navRef")} value={ui.f.price(nav)} />
        {side === "buy" && route === "vault" ? (
          <Row
            label={ui.t("trade.maxPay")}
            value={amount > 0n ? ui.f.usd(toNum(amount)) : "—"}
          />
        ) : (
          <Row
            label={ui.t("trade.minimum")}
            value={out > 0n ? fmtOut(minOut) : "—"}
          />
        )}
        {route === "vault" ? (
          <Row
            label={ui.t("trade.treasuryShare")}
            value={ui.f.usd(toNum(vault.acc + vault.ret))}
          />
        ) : (
          <Row
            label={ui.t("trade.taxPaid")}
            value={`${ui.f.shares(toNum(pool.tax))} ${index.symbol}`}
          />
        )}
      </dl>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-[#9BA19A]">{ui.t("trade.slippage")}</span>
        <div className="w-full max-w-[220px]">
          <Segmented
            value={slippage}
            label={ui.t("trade.slippage")}
            small
            onChange={setSlippage}
            options={[
              { id: "0.5", label: "0.5%" },
              { id: "1", label: "1%" },
              { id: "2", label: "2%" },
            ]}
          />
        </div>
      </div>
      {route === "vault" && vault.legs.length ? (
        <div className={cx("border border-white/10", R_CTRL)}>
          <button
            type="button"
            onClick={() => setLegsOpen(!legsOpen)}
            className="flex min-h-[40px] w-full items-center justify-between gap-2 px-3 text-left text-xs font-semibold text-[#D4D4D4]"
          >
            <span>{ui.t("trade.legs", { n: vault.legs.length })}</span>
            <ChevronDown
              aria-hidden="true"
              className={cx(
                "h-4 w-4 shrink-0 transition-transform",
                legsOpen && "rotate-180",
              )}
            />
          </button>
          {legsOpen ? (
            <ul className="divide-y divide-white/10 border-t border-white/10 px-3">
              {vault.legs.map((leg) => (
                <li
                  key={leg.asset}
                  className="flex items-center justify-between gap-2 py-1.5 text-xs"
                >
                  <span className="min-w-0 break-words">
                    {assetName(ui, snap.assets[low(leg.asset)]) === "—"
                      ? ui.t("unit.usd")
                      : assetName(ui, snap.assets[low(leg.asset)])}
                  </span>
                  <span className="shrink-0 font-mono text-[#9BA19A]">
                    {ui.f.qty(toNum(leg.amount))} ·{" "}
                    {leg.usd === null ? "—" : ui.f.usd(toNum(leg.usd))}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {over ? (
        <Alert tone="warning">
          {side === "buy" ? ui.t("err.balanceUsd") : ui.t("err.balanceShares")}
        </Alert>
      ) : null}
      {liveBlocked ? (
        <Alert tone="info">
          {route === "pool" ? ui.t("err.poolUnavailable") : ui.t("err.needsRouter")}
        </Alert>
      ) : null}
      <TxButton
        data-fusion-btn="primary"
        state={tx.state}
        idleLabel={cta}
        data-fusion-fill={ready ? side : undefined}
        style={ready ? (side === "buy" ? ui.buyFill : ui.sellFill) : undefined}
        className="h-auto min-h-[48px] w-full whitespace-normal py-2"
        disabled={ready && (!!issue || over || liveBlocked || txBusy(tx.state))}
        onClick={submit}
      >
        {txLabel(ui, tx.state, cta)}
      </TxButton>
      <p className="text-xs leading-5 text-[#9BA19A]">
        {route === "vault"
          ? side === "buy"
            ? ui.t("trade.noteMint")
            : ui.t("trade.noteRedeem")
          : ui.t("trade.notePool")}
      </p>
    </Panel>
  );
}

// ───────────────────────────── market page ─────────────────────────────

function Metric({
  label,
  value,
  hint,
  valueClass,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  valueClass?: string;
}) {
  return (
    <div className="min-w-0 bg-[#0A0C0B] p-3">
      <dt className="text-[11px] text-[#7C827C]">{label}</dt>
      <dd
        className={cx(
          "mt-1 break-words font-mono text-base font-bold leading-tight",
          valueClass,
        )}
      >
        {value}
      </dd>
      {hint ? (
        <dd className="mt-0.5 text-[11px] leading-4 text-[#9BA19A]">{hint}</dd>
      ) : null}
    </div>
  );
}

function DetailView({
  ctx,
  index,
  onBack,
}: {
  ctx: Ctx;
  index: IndexState;
  onBack: () => void;
}) {
  const { ui, snap, now } = ctx;
  const b = backing(snap, index);
  const price = poolPrice(index);
  const premium = premiumOf(snap, index);
  const active = taxActive(index, now);
  const ends = taxEnds(index);
  const change = index.change ?? 0;
  return (
    <div className="space-y-4">
      <Crumb ctx={ctx} here={index.symbol} onUp={onBack} />
      <section
        className={cx(
          R_PANEL,
          "border border-white/[0.08] bg-[#0A0C0B] p-4 sm:p-5",
        )}
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <TickerMark symbol={index.symbol} large />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-black leading-tight sm:text-2xl">
                  {index.symbol}
                </h2>
                <StatusBadge tone="success">{ui.t("status.live")}</StatusBadge>
              </div>
              <p className="break-words text-sm text-[#D4D4D4]">
                {indexName(ui, index)}
              </p>
              <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-[#7C827C]">
                <span>
                  {ui.t("market.ca", { address: shortAddress(index.token) })}
                </span>
                {index.launchedAt ? (
                  <span>
                    {ui.t("market.age", {
                      time: ui.f.duration(now - index.launchedAt),
                    })}
                  </span>
                ) : null}
                {index.holders ? (
                  <span>
                    {ui.t("stat.holders", { n: ui.f.int(index.holders) })}
                  </span>
                ) : null}
              </p>
            </div>
          </div>
          <div className="text-right">
            <p className="font-mono text-2xl font-black leading-tight sm:text-3xl">
              {ui.f.price(price)}
            </p>
            <p
              className={cx(
                "font-mono text-sm font-semibold",
                toneText(ui, change),
              )}
            >
              {ui.f.pct(change)} {ui.t("stat.24h")}
            </p>
          </div>
        </div>
        {index.themeKey ? (
          <p className="mt-3 text-sm leading-6 text-[#9BA19A]">
            {ui.t(index.themeKey)}
          </p>
        ) : null}
        <dl
          className={cx(
            "mt-4 grid grid-cols-2 gap-px overflow-hidden border border-white/[0.06] bg-white/[0.06] sm:grid-cols-4",
            R_CTRL,
          )}
        >
          <Metric
            label={ui.t("stat.mcap")}
            value={ui.f.usd(marketCap(index))}
            hint={ui.t("stat.supplyHint", {
              n: ui.f.shares(toNum(index.outstanding)),
            })}
          />
          <Metric
            label={ui.t("stat.backing")}
            value={ui.f.usd(b.total)}
            valueClass={ACCENT_TEXT}
            hint={
              index.vaultGrowth === undefined
                ? undefined
                : ui.t("vault.growth", { pct: ui.f.pct(index.vaultGrowth) })
            }
          />
          <Metric
            label={ui.t("stat.nav")}
            value={ui.f.price(b.nav)}
            hint={ui.t("chip.premium", { value: ui.f.pct(premium) })}
          />
          <Metric
            label={ui.t("stat.tax")}
            value={ui.t("stat.taxValue", {
              buy: ui.f.bps(index.cfg.buyTaxBps),
              sell: ui.f.bps(index.cfg.sellTaxBps),
            })}
            hint={
              ends === 0
                ? undefined
                : active
                  ? ui.t("revenue.endsIn", { time: ui.f.duration(ends - now) })
                  : ui.t("chip.taxEnded")
            }
          />
        </dl>
      </section>
      <BuyersStrip ctx={ctx} index={index} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 lg:col-start-2 lg:row-start-1">
          <div className="lg:sticky lg:top-24">
            <TradePanel ctx={ctx} index={index} />
          </div>
        </div>
        <div className="min-w-0 space-y-4 lg:col-start-1 lg:row-start-1">
          <VaultPanel ctx={ctx} index={index} />
          <RevenuePanel ctx={ctx} index={index} />
        </div>
      </div>
    </div>
  );
}

function VaultPanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, snap } = ctx;
  const b = backing(snap, index);
  const order = index.assets
    .map((asset, i) => ({ asset, i }))
    .sort((a, z) => b.weights[z.i] - b.weights[a.i]);
  return (
    <Panel>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-base font-bold">
            <SecNo n={2} />
            {ui.t("vault.title")}
          </h3>
          <p className="mt-0.5 text-xs leading-5 text-[#9BA19A]">
            {ui.t("vault.hint")}
          </p>
        </div>
        <p
          className={cx(
            "font-mono text-2xl font-black leading-tight",
            ACCENT_TEXT,
          )}
        >
          {ui.f.usd(b.total)}
        </p>
      </div>
      <div className="mt-4">
        <BasketBar weights={b.weights} />
      </div>
      <ul className="mt-3 divide-y divide-white/[0.06]">
        {order.map(({ asset, i }) => {
          const info = snap.assets[low(asset)];
          const value = toNum(assetValue(snap, asset, index.collateral[i]));
          return (
            <li
              key={asset}
              className="flex items-center justify-between gap-3 py-2 text-sm"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cx(
                    "h-2.5 w-2.5 shrink-0 rounded-[3px]",
                    SHADES[i % SHADES.length],
                  )}
                />
                <span className="min-w-0">
                  <span className="block break-words font-semibold">
                    {isUsd(snap, asset)
                      ? ui.t("unit.usd")
                      : assetName(ui, info)}
                  </span>
                  <span className="block font-mono text-[11px] text-[#9BA19A]">
                    {ui.t("vault.held", {
                      qty: ui.f.qty(toNum(index.collateral[i])),
                      price: ui.f.price(assetPrice(snap, asset)),
                    })}
                  </span>
                </span>
              </span>
              <span className="shrink-0 text-right font-mono text-xs">
                <span className="block font-semibold">{ui.f.usd(value)}</span>
                <span className="text-[#9BA19A]">
                  {ui.f.pct(b.weights[i], false)}
                </span>{" "}
                <span className={toneText(ui, info?.change ?? 0)}>
                  {ui.f.pct(info?.change ?? 0)}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
      {b.strategy > 0 ? (
        <p className="mt-2 text-xs leading-5 text-[#9BA19A]">
          {ui.t("vault.cash", {
            value: ui.f.usd(b.strategy),
            pct: ui.f.pct(b.total > 0 ? b.strategy / b.total : 0, false),
          })}
        </p>
      ) : null}
      <div className="mt-4 border-t border-white/[0.06] pt-4">
        <TreasuryPanel ctx={ctx} index={index} />
      </div>
    </Panel>
  );
}

const SPLIT_COLORS = {
  dividends: "bg-[#F0B90B]",
  lp: "bg-[#9C85FF]",
  acc: "bg-[var(--fusion-accent,#D0FF00)]",
  ret: "bg-[#2EBD85]",
  creator: "bg-[#C9CEC8]",
};

function RevenuePanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, now } = ctx;
  const split = splitOf(index.cfg);
  const ends = taxEnds(index);
  const active = taxActive(index, now);
  const nav = backing(ctx.snap, index).nav;
  const rows: Array<[keyof typeof SPLIT_COLORS, number]> = [
    ["dividends", split.dividends],
    ["lp", split.lp],
    ["acc", split.acc],
    ["ret", split.ret],
    ["creator", split.creator],
  ];
  return (
    <Panel>
      <SectionTitle
        n={3}
        title={ui.t("revenue.title")}
        hint={ui.t("revenue.hint")}
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <Chip>
          {ui.t("chip.tax", {
            buy: ui.f.bps(index.cfg.buyTaxBps),
            sell: ui.f.bps(index.cfg.sellTaxBps),
          })}
        </Chip>
        {ends === 0 ? (
          <Chip tone="muted">{ui.t("revenue.endUnknown")}</Chip>
        ) : active ? (
          <Chip tone="accent">
            <Clock aria-hidden="true" className="h-3 w-3" />
            {ui.t("revenue.endsIn", { time: ui.f.duration(ends - now) })}
          </Chip>
        ) : (
          <Chip tone="muted">{ui.t("revenue.ended")}</Chip>
        )}
      </div>
      <div className="mt-3">
        <SplitBar
          parts={rows.map(([key, bps]) => ({
            bps,
            className: SPLIT_COLORS[key],
          }))}
        />
      </div>
      <dl className="mt-2 grid gap-x-6 text-sm sm:grid-cols-2">
        {rows.map(([key, bps]) => (
          <Row
            key={key}
            label={
              <span className="inline-flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cx("h-2 w-2 rounded-full", SPLIT_COLORS[key])}
                />
                {ui.t(`split.${key}`)}
              </span>
            }
            value={ui.f.bps(bps)}
            valueClass={bps === 0 ? "text-[#9BA19A]" : undefined}
          />
        ))}
      </dl>
      <p className="mt-2 text-xs leading-5 text-[#9BA19A]">
        {ui.t("revenue.commission")}
      </p>
      {index.cfg.dividendBps > 0 ? (
        <p className="mt-1 text-xs leading-5 text-[#9BA19A]">
          {ui.t("revenue.minHold", {
            shares: ui.f.shares(toNum(index.cfg.minimumShareBalance)),
            value: ui.f.usd(toNum(index.cfg.minimumShareBalance) * nav),
          })}
        </p>
      ) : null}
      {index.revenue !== undefined ? (
        <dl className="mt-2 text-sm">
          <Row
            label={ui.t("revenue.lifetime")}
            value={ui.f.usd(toNum(index.revenue))}
          />
        </dl>
      ) : null}
    </Panel>
  );
}

function ActionRow({
  title,
  detail,
  status,
  children,
}: {
  title: string;
  detail: ReactNode;
  status?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          {title}
          {status}
        </p>
        <div className="mt-0.5 text-xs leading-5 text-[#9BA19A]">{detail}</div>
      </div>
      {children ? (
        <div className="w-full shrink-0 sm:w-44">{children}</div>
      ) : null}
    </div>
  );
}

function TreasuryPanel({ ctx, index }: { ctx: Ctx; index: IndexState }) {
  const { ui, snap, now, wallet } = ctx;
  const [open, setOpen] = useState(false);
  const txDispatch = useTx(ctx);
  const txObserve = useTx(ctx);
  const txAcc = useTx(ctx);
  const txRet = useTx(ctx);
  const txForward = useTx(ctx);
  const [observing, setObserving] = useState<string>("");
  const acc = accumulationPlan(snap, index);
  const ret = retirementPlan(snap, index);
  const creatorDue = index.creatorCredit + index.pending.creator;
  const ready = wallet.isConnected && !wallet.isWrongNetwork;
  const guard = (fn: () => void) => () =>
    !wallet.isConnected
      ? ctx.connect()
      : wallet.isWrongNetwork
        ? ctx.switchNetwork()
        : fn();
  const priceTargets = [
    ...index.assets.filter((asset) => !isUsd(snap, asset)),
    ...(index.cfg.retirementBps > 0 ? [index.token] : []),
  ];
  const button = (
    state: TxButtonState,
    label: string,
    onClick: () => void,
    disabled: boolean,
  ) => (
    <TxButton
      data-fusion-btn="secondary"
      state={state}
      idleLabel={label}
      size="sm"
      variant="outline"
      className="h-auto min-h-[36px] w-full whitespace-normal py-1.5"
      disabled={ready && (disabled || txBusy(state))}
      onClick={onClick}
    >
      {txLabel(ui, state, label)}
    </TxButton>
  );
  return (
    <div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <StatBox
          label={ui.t("treasury.acc")}
          value={ui.f.usd(toNum(acc.budget))}
          hint={
            index.cfg.accumulationBps > 0
              ? ui.t("treasury.accHint")
              : ui.t("treasury.off")
          }
        />
        <StatBox
          label={ui.t("treasury.ret")}
          value={ui.f.usd(toNum(ret.pot))}
          hint={
            index.cfg.retirementBps > 0
              ? ui.t("treasury.retHint")
              : ui.t("treasury.off")
          }
        />
        <StatBox
          label={ui.t("treasury.waiting")}
          value={
            index.undispatched === null
              ? "—"
              : ui.f.usd(toNum(index.undispatched))
          }
          hint={ui.t("treasury.waitingHint")}
        />
        <StatBox
          label={ui.t("treasury.creator")}
          value={ui.f.usd(toNum(creatorDue))}
          hint={ui.t("treasury.creatorHint")}
        />
      </div>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={cx(
          "mt-3 flex min-h-[44px] w-full items-center justify-between gap-2 border border-white/10 px-3 text-left text-sm font-semibold hover:border-white/25",
          R_CTRL,
        )}
      >
        <span className="flex items-center gap-2">
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
          {ui.t("treasury.actions")}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cx(
            "h-4 w-4 shrink-0 transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {open ? (
        <div className="mt-1 divide-y divide-white/10">
          <ActionRow
            title={ui.t("treasury.dispatch")}
            detail={ui.t("treasury.dispatchDetail")}
          >
            {index.undispatched === null ? (
              <p className="text-xs leading-5 text-[#9BA19A]">
                {ui.t("err.dispatchUnavailable")}
              </p>
            ) : (
              button(
                txDispatch.state,
                ui.t("treasury.dispatchCta"),
                guard(() =>
                  txDispatch.run(
                    (step) => ctx.backend.dispatch(index, step),
                    "toast.dispatched",
                  ),
                ),
                !index.undispatched,
              )
            )}
          </ActionRow>
          <div className="py-3">
            <p className="text-sm font-semibold">{ui.t("treasury.prices")}</p>
            <p className="mt-0.5 text-xs leading-5 text-[#9BA19A]">
              {ui.t("treasury.pricesHint")}
            </p>
            <ul className="mt-2 grid gap-2 sm:grid-cols-2">
              {priceTargets.map((asset) => {
                const state = twapState(index, asset, now);
                const obs = index.observations[low(asset)];
                const waitLeft = obs
                  ? obs.timestamp + TWAP_MIN_WINDOW - now
                  : 0;
                const name = same(asset, index.token)
                  ? index.symbol
                  : assetName(ui, snap.assets[low(asset)]);
                return (
                  <li
                    key={asset}
                    className={cx(
                      "flex min-h-[48px] items-center justify-between gap-2 border border-white/10 px-3 py-1.5",
                      R_CTRL,
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block break-words text-sm font-semibold">
                        {name}
                      </span>
                      <span
                        className={cx(
                          "block text-[11px] leading-4",
                          state === "ready" ? ACCENT_TEXT : "text-[#9BA19A]",
                        )}
                      >
                        {state === "wait"
                          ? ui.t("twap.waitDetail", {
                              time: ui.f.duration(waitLeft),
                            })
                          : ui.t(`twap.${state}`)}
                      </span>
                    </span>
                    {state === "record" || state === "none" ? (
                      <div className="w-28 shrink-0">
                        {button(
                          observing === asset ? txObserve.state : "idle",
                          ui.t("treasury.record"),
                          guard(() => {
                            setObserving(asset);
                            void txObserve.run(
                              (step) => ctx.backend.observe(index, asset, step),
                              "toast.observed",
                            );
                          }),
                          false,
                        )}
                      </div>
                    ) : state === "ready" ? (
                      <Check
                        aria-hidden="true"
                        className={cx("h-4 w-4 shrink-0", ACCENT_TEXT)}
                      />
                    ) : (
                      <Clock
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0 text-[#9BA19A]"
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
          {index.cfg.accumulationBps > 0 ? (
            <ActionRow
              title={ui.t("treasury.runAcc")}
              status={
                <Chip tone={acc.ready ? "accent" : "muted"}>
                  {acc.ready
                    ? ui.t("treasury.ready")
                    : ui.t("treasury.notReady")}
                </Chip>
              }
              detail={
                !acc.pricesReady
                  ? ui.t("treasury.needPrices")
                  : now < acc.cooldownEnds
                    ? ui.t("treasury.cooldown", {
                        time: ui.f.duration(acc.cooldownEnds - now),
                      })
                    : acc.budget < index.cfg.minStrategyQuote
                      ? ui.t("treasury.belowMin", {
                          min: ui.f.usd(toNum(index.cfg.minStrategyQuote)),
                        })
                      : ui.t("treasury.accDetail", {
                          used: ui.f.usd(toNum(acc.used)),
                          pct: ui.f.pct(toNum(acc.scale), false),
                        })
              }
            >
              {button(
                txAcc.state,
                ui.t("treasury.runAccCta"),
                guard(() =>
                  txAcc.run(
                    (step) => ctx.backend.accumulate(index, acc.scale, step),
                    "toast.accumulated",
                  ),
                ),
                !acc.ready,
              )}
            </ActionRow>
          ) : null}
          {index.cfg.retirementBps > 0 ? (
            <ActionRow
              title={ui.t("treasury.runRet")}
              status={
                ret.budget > 0n ? (
                  <Chip tone={ret.accretive ? "accent" : "warn"}>
                    {ret.accretive
                      ? ui.t("treasury.accretive")
                      : ui.t("treasury.dilutive")}
                  </Chip>
                ) : null
              }
              detail={
                ret.state !== "ready" || !ret.inBand
                  ? ui.t("treasury.needSharePrice")
                  : now < ret.cooldownEnds
                    ? ui.t("treasury.cooldown", {
                        time: ui.f.duration(ret.cooldownEnds - now),
                      })
                    : ret.budget < index.cfg.minStrategyQuote
                      ? ui.t("treasury.belowMin", {
                          min: ui.f.usd(toNum(index.cfg.minStrategyQuote)),
                        })
                      : ui.t("treasury.retDetail", {
                          budget: ui.f.usd(toNum(ret.budget)),
                          shares: ui.f.shares(toNum(ret.shares)),
                          price: ui.f.price(ret.effective),
                        })
              }
            >
              {button(
                txRet.state,
                ui.t("treasury.runRetCta"),
                guard(() =>
                  txRet.run(
                    (step) => ctx.backend.retire(index, ret.budget, step),
                    "toast.retired",
                  ),
                ),
                !ret.ready,
              )}
            </ActionRow>
          ) : null}
          <ActionRow
            title={ui.t("treasury.forward")}
            detail={ui.t("treasury.forwardDetail", {
              value: ui.f.usd(toNum(creatorDue)),
            })}
          >
            {button(
              txForward.state,
              ui.t("treasury.forwardCta"),
              guard(() =>
                txForward.run(
                  (step) => ctx.backend.forward(index, step),
                  "toast.forwarded",
                ),
              ),
              creatorDue === 0n,
            )}
          </ActionRow>
          <p className="pt-3 text-xs leading-5 text-[#9BA19A]">
            {ui.t("treasury.footnote")}
          </p>
        </div>
      ) : null}
    </div>
  );
}

// ───────────────────────────── portfolio ─────────────────────────────

function DividendRow({
  ctx,
  index,
  amount,
  held,
  mask,
}: {
  ctx: Ctx;
  index: IndexState;
  amount: bigint;
  held: bigint;
  mask: (text: string) => string;
}) {
  const { ui, snap } = ctx;
  const tx = useTx(ctx);
  const eligible = held >= index.cfg.minimumShareBalance && held > 0n;
  const label = ui.t("portfolio.claim");
  return (
    <ActionRow
      title={indexName(ui, index)}
      status={
        <Chip tone={eligible ? "accent" : "muted"}>
          {eligible
            ? ui.t("portfolio.eligible")
            : ui.t("portfolio.needMore", {
                n: ui.f.shares(toNum(index.cfg.minimumShareBalance - held)),
              })}
        </Chip>
      }
      detail={mask(
        ui.t("portfolio.claimable", { value: ui.f.usd(toNum(amount)) }),
      )}
    >
      {snap.dividendsLive ? (
        <TxButton
          data-fusion-btn="secondary"
          state={tx.state}
          idleLabel={label}
          size="sm"
          variant="outline"
          className="h-auto min-h-[36px] w-full whitespace-normal py-1.5"
          disabled={amount === 0n || txBusy(tx.state)}
          onClick={() =>
            tx.run((step) => ctx.backend.claim(index, step), "toast.claimed")
          }
        >
          {txLabel(ui, tx.state, label)}
        </TxButton>
      ) : (
        <p className="text-xs text-[#9BA19A]">{ui.t("err.claimUnavailable")}</p>
      )}
    </ActionRow>
  );
}

function PortfolioView({ ctx, embedded }: { ctx: Ctx; embedded?: boolean }) {
  const { ui, snap, wallet } = ctx;
  const [hidden, setHidden] = useState(false);
  const mask = (text: string) => (hidden ? "••••" : text);
  if (!wallet.isConnected || !snap.user) {
    return (
      <div
        className={
          embedded
            ? "flex flex-col items-start gap-3 border-t border-white/[0.06] p-4"
            : cx(
                R_PANEL,
                "flex flex-col items-start gap-3 border border-white/[0.08] bg-[#0A0C0B] p-4",
              )
        }
      >
        <Wallet aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
        <h2 className="text-lg font-black">{ui.t("portfolio.guestTitle")}</h2>
        <p className="text-sm leading-6 text-[#9BA19A]">
          {ui.t("portfolio.guestBody")}
        </p>
        <Button data-fusion-btn="primary" onClick={ctx.connect}>
          {ui.t("holdings.connect")}
        </Button>
      </div>
    );
  }
  const user = snap.user;
  const positions = snap.indexes
    .map((index) => {
      const shares = user.shares[low(index.token)] ?? 0n;
      const nav = backing(snap, index).nav;
      return {
        index,
        shares,
        navValue: toNum(shares) * nav,
        poolValue: toNum(shares) * poolPrice(index),
      };
    })
    .filter((row) => row.shares > 0n)
    .sort((a, b) => b.navValue - a.navValue);
  const total = positions.reduce((sum, row) => sum + row.navValue, 0);
  const poolTotal = positions.reduce((sum, row) => sum + row.poolValue, 0);
  const claimable = snap.indexes.reduce(
    (sum, index) => sum + (user.dividends[low(index.token)] ?? 0n),
    0n,
  );
  const dividendRows = snap.indexes.filter(
    (index) =>
      index.cfg.dividendBps > 0 &&
      ((user.shares[low(index.token)] ?? 0n) > 0n ||
        (user.dividends[low(index.token)] ?? 0n) > 0n),
  );
  const kindIcon = {
    mint: Layers,
    redeem: ArrowRightLeft,
    buy: Plus,
    sell: ArrowRightLeft,
    claim: Gift,
    create: Sparkles,
  };
  return (
    <div className={embedded ? "space-y-3" : "space-y-4"}>
      <div
        className={cx(
          "flex items-center justify-between gap-2",
          embedded && "px-4",
        )}
      >
        {embedded ? (
          wallet.address ? (
            <span className="flex items-center gap-1.5 font-mono text-xs">
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full bg-[var(--fusion-accent,#D0FF00)]"
              />
              {shortAddress(wallet.address)}
            </span>
          ) : (
            <span />
          )
        ) : (
          <h2 className="text-lg font-black">{ui.t("portfolio.title")}</h2>
        )}
        <Button
          data-fusion-btn="secondary"
          variant="outline"
          size="sm"
          onClick={() => setHidden(!hidden)}
        >
          {hidden ? (
            <Eye aria-hidden="true" className="h-4 w-4" />
          ) : (
            <EyeOff aria-hidden="true" className="h-4 w-4" />
          )}
          {hidden ? ui.t("portfolio.show") : ui.t("portfolio.hide")}
        </Button>
      </div>
      <div
        className={
          embedded
            ? "border-t border-white/[0.06]"
            : cx(R_PANEL, "border border-white/[0.08] bg-[#0A0C0B]")
        }
      >
        <div className="grid grid-cols-2 gap-2 p-4 md:grid-cols-4">
          <StatBox
            label={ui.t("portfolio.total")}
            value={mask(ui.f.usd(total))}
            hint={ui.t("portfolio.totalHint")}
          />
          <StatBox
            label={ui.t("portfolio.poolTotal")}
            value={mask(ui.f.usd(poolTotal))}
            hint={
              total > 0
                ? ui.t("chip.premium", {
                    value: ui.f.pct(poolTotal / total - 1),
                  })
                : undefined
            }
          />
          <StatBox
            label={ui.t("portfolio.cash")}
            value={mask(ui.f.usd(toNum(user.usd)))}
          />
          <StatBox
            label={ui.t("portfolio.dividends")}
            value={mask(ui.f.usd(toNum(claimable)))}
            hint={ui.t("portfolio.dividendsHint")}
          />
        </div>
        <section data-fusion-split="" className="border-t border-white/[0.08] p-4">
          <SectionTitle
            n={embedded ? undefined : 1}
            title={ui.t("portfolio.positions")}
            hint={ui.t("portfolio.positionsHint")}
          />
          {positions.length === 0 ? (
            <p className="mt-3 text-sm text-[#9BA19A]">
              {ui.t("portfolio.empty")}
            </p>
          ) : null}
          <ul className="mt-2 divide-y divide-white/10">
            {positions.map((row) => (
              <li key={row.index.token}>
                <button
                  type="button"
                  onClick={() => ctx.open(row.index.token)}
                  className="flex w-full items-center gap-3 py-3 text-left hover:bg-white/[0.03]"
                >
                  <TickerMark symbol={row.index.symbol} />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-sm font-bold">
                      {indexName(ui, row.index)}
                    </span>
                    <span className="block font-mono text-xs text-[#9BA19A]">
                      {mask(
                        `${ui.f.shares(toNum(row.shares))} ${row.index.symbol}`,
                      )}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block font-mono text-sm font-semibold">
                      {mask(ui.f.usd(row.navValue))}
                    </span>
                    <span className="block font-mono text-xs text-[#9BA19A]">
                      {total > 0 ? ui.f.pct(row.navValue / total, false) : "—"}
                    </span>
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-[#9BA19A]"
                  />
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section data-fusion-split="" className="border-t border-white/[0.08] p-4">
          <SectionTitle
            n={embedded ? undefined : 2}
            title={ui.t("portfolio.dividendsTitle")}
            hint={ui.t("portfolio.dividendsBody")}
            right={
              <Gift aria-hidden="true" className="h-5 w-5 text-[#F0B90B]" />
            }
          />
          {dividendRows.length === 0 ? (
            <p className="mt-3 text-sm text-[#9BA19A]">
              {ui.t("portfolio.noDividends")}
            </p>
          ) : null}
          <div className="divide-y divide-white/10">
            {dividendRows.map((index) => (
              <DividendRow
                key={index.token}
                ctx={ctx}
                index={index}
                amount={user.dividends[low(index.token)] ?? 0n}
                held={user.shares[low(index.token)] ?? 0n}
                mask={mask}
              />
            ))}
          </div>
        </section>
        <section data-fusion-split="" className="border-t border-white/[0.08] p-4">
          <SectionTitle
            n={embedded ? undefined : 3}
            title={ui.t("portfolio.activity")}
          />
          {user.activity.length === 0 ? (
            <p className="mt-3 text-sm text-[#9BA19A]">
              {ui.t("portfolio.noActivity")}
            </p>
          ) : null}
          <ul className="mt-2 divide-y divide-white/10">
            {user.activity.slice(0, 8).map((item, i) => {
              const Icon = kindIcon[item.kind];
              const index = snap.indexes.find((row) =>
                same(row.token, item.token),
              );
              return (
                <li key={i} className="flex items-center gap-3 py-2 text-sm">
                  <Icon
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-[#9BA19A]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-semibold">
                      {ui.t(`activity.${item.kind}`, {
                        ticker: index?.symbol ?? "",
                      })}
                    </span>
                    <span className="block font-mono text-[11px] text-[#9BA19A]">
                      {dateLabel(item.at)}
                    </span>
                  </span>
                  <span className="shrink-0 text-right font-mono text-xs">
                    {item.shares > 0n ? (
                      <span className="block">
                        {mask(
                          `${ui.f.shares(toNum(item.shares))} ${index?.symbol ?? ""}`,
                        )}
                      </span>
                    ) : null}
                    {item.usd > 0n ? (
                      <span className="block text-[#9BA19A]">
                        {mask(ui.f.usd(toNum(item.usd)))}
                      </span>
                    ) : null}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </div>
  );
}

// ───────────────────────────── create ─────────────────────────────

// ───────────────────────────── launch page: presets + helpers ─────────────────────────────

const LAUNCH_DRAFT = "fusion.launch.draft.v1";

const LAUNCH_SIZE_CHIPS = ["250", "500", "1000", "5000"];

const LAUNCH_POOL_CHIPS = [10, 15, 20, 30];

const TAX_CHIPS = ["0", "1", "2", "3", "5", "10"];

const TAX_DAY_CHIPS = ["7", "30", "90", "365"];

const INDEX_SIZES = [3, 5, 10];

const INDEX_CAPS_BPS = [0, 2_500, 3_500, 5_000];

const PICKER_PAGE = 40;

const FEE_KEYS = ["dividends", "lp", "acc", "ret"] as const;

type LaunchSection = "identity" | "assets" | "weights" | "size" | "fees";

const STAGE_OF: Record<LaunchSection, number> = {
  identity: 0,
  assets: 1,
  weights: 1,
  size: 2,
  fees: 2,
};

const LAUNCH_STEPS = ["identity", "vault", "economics", "review"] as const;

const PICK_SORT_ICONS: Record<"cap" | "change" | "name", typeof Landmark> = {
  cap: Landmark,
  change: Activity,
  name: ArrowDownUp,
};

const NO_PICK_FILTERS = {
  groups: [] as Group[],
  eligibleOnly: false,
  minCap: 0,
  gainers: false,
};

const AVATAR_EMOJI = [
  "🐸",
  "🐶",
  "🐱",
  "🦍",
  "🐳",
  "🚀",
  "🌙",
  "💎",
  "🔥",
  "🍌",
  "🐷",
  "🦊",
  "🐻",
  "🐼",
  "🐵",
  "👽",
  "🤖",
  "👾",
  "🍕",
  "🦄",
  "🐉",
  "🐙",
  "🦈",
  "🍄",
  "⚡",
  "🧠",
  "🥷",
  "👑",
  "🐲",
  "🦖",
];

const AVATAR_BG = [
  "#C8F43C",
  "#6A45FF",
  "#FF7444",
  "#FFC53D",
  "#48B2FF",
  "#3DD68C",
  "#FF5C9A",
  "#EEF1E2",
  "#A792FF",
];

/** Placeholder token image: an emoji on a colour, fixed per address. Real token images replace it via src. */
function TokenAvatar({
  seed,
  symbol,
  size = "sm",
  src,
}: {
  seed: string;
  symbol: string;
  size?: "xs" | "sm" | "md" | "lg";
  src?: string;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  let h = 0;
  for (const ch of low(seed) + symbol)
    h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  const dims = {
    xs: "h-7 w-7 text-sm",
    sm: "h-10 w-10 text-xl",
    md: "h-12 w-12 text-2xl",
    lg: "aspect-square w-full text-6xl",
  }[size];
  if (src && !imageFailed)
    return (
      <img
        src={src}
        alt=""
        onError={() => setImageFailed(true)}
        className={cx("shrink-0 object-cover", dims)}
      />
    );
  return (
    <span
      aria-hidden="true"
      className={cx("grid shrink-0 place-items-center leading-none", dims)}
      style={{ background: AVATAR_BG[h % AVATAR_BG.length] }}
    >
      {AVATAR_EMOJI[(h >>> 4) % AVATAR_EMOJI.length]}
    </span>
  );
}

const SECTION_OF_ERROR: Record<string, LaunchSection> = {
  "err.create.names": "identity",
  "err.create.image": "identity",
  "err.create.symbol": "identity",
  "err.create.links": "identity",
  "err.create.assetCount": "assets",
  "err.create.ineligible": "assets",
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

const bpsText = (bps: number) =>
  (bps / 100)
    .toFixed(2)
    .replace(/\.00$/, "")
    .replace(/(\.\d)0$/, "$1");

function suggestTicker(name: string) {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (!words.length) return "";
  if (words.length === 1) return words[0].slice(0, 6);
  const initials = words.map((word) => word[0]).join("");
  return (
    initials.length >= 3
      ? initials
      : initials + words[words.length - 1].slice(1, 4 - initials.length + 1)
  ).slice(0, 6);
}

/** Move `amount` bps into (positive) or out of (negative) the free rows, in proportion to what they hold; equal split when they hold nothing. */
function spreadBps(
  values: number[],
  amount: number,
  skip: ReadonlySet<number>,
): number[] {
  const free = values.map((_, i) => i).filter((i) => !skip.has(i));
  if (!free.length || amount === 0) return values;
  const base = free.reduce((sum, i) => sum + values[i], 0);
  if (amount < 0 && base === 0) return values;
  const raw = free.map((i) =>
    base > 0 ? (amount * values[i]) / base : amount / free.length,
  );
  const whole = raw.map((r) => Math.trunc(r));
  let rest = amount - whole.reduce((sum, x) => sum + x, 0);
  const order = raw
    .map((r, k) => ({ k, frac: Math.abs(r - Math.trunc(r)) }))
    .sort((x, y) => y.frac - x.frac || x.k - y.k);
  for (let j = 0; rest !== 0 && j < order.length * 4; j++) {
    const k = order[j % order.length].k;
    const step = Math.sign(rest);
    if (values[free[k]] + whole[k] + step < 0) continue;
    whole[k] += step;
    rest -= step;
  }
  const next = [...values];
  free.forEach((i, k) => {
    next[i] = Math.max(0, values[i] + whole[k]);
  });
  return next;
}

/** Whole-number bps summing to 10,000 by largest remainder. */
function toBps(parts: number[]): number[] {
  const sum = parts.reduce((s, x) => s + x, 0);
  if (!(sum > 0)) return parts.map(() => 0);
  const raw = parts.map((x) => (x / sum) * 10_000);
  const floors = raw.map(Math.floor);
  let rest = 10_000 - floors.reduce((s, x) => s + x, 0);
  const order = raw
    .map((r, i) => ({ i, f: r - Math.floor(r) }))
    .sort((a, b) => b.f - a.f || a.i - b.i);
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--)
    floors[order[k].i]++;
  return floors;
}

/** Market-cap weights with an optional per-asset cap (excess re-spread to the uncapped until stable). */
function capWeights(caps: number[], capBps: number): number[] {
  const n = caps.length;
  if (!n) return [];
  const limit = capBps > 0 && n * capBps >= 10_000 ? capBps : 10_000;
  const w = new Array<number>(n).fill(0);
  const fixed = new Array<boolean>(n).fill(false);
  for (let round = 0; round <= n; round++) {
    const free = caps.map((_, i) => i).filter((i) => !fixed[i]);
    const left = 10_000 - w.reduce((s, x, i) => s + (fixed[i] ? x : 0), 0);
    const sum = free.reduce((s, i) => s + caps[i], 0);
    for (const i of free) w[i] = (left * caps[i]) / sum;
    let changed = false;
    for (const i of free)
      if (w[i] > limit) {
        w[i] = limit;
        fixed[i] = true;
        changed = true;
      }
    if (!changed) break;
  }
  return toBps(w);
}

interface LaunchDraft {
  form: CreateForm;
  total: string;
  poolPct: number;
  symbolEdited: boolean;
  mode: "pick" | "index" | "copy";
}

function readLaunchDraft(): LaunchDraft | null {
  try {
    const raw = readFusionStorage(LAUNCH_DRAFT);
    return raw ? (JSON.parse(raw) as LaunchDraft) : null;
  } catch {
    return null;
  }
}

function scrollToSection(id: string) {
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

function PctInput({
  bps,
  label,
  disabled,
  onCommit,
}: {
  bps: number;
  label: string;
  disabled?: boolean;
  onCommit: (bps: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const parsed = Number(draft.replace(",", "."));
    setDraft(null);
    if (draft.trim() !== "" && Number.isFinite(parsed))
      onCommit(Math.round(parsed * 100));
  };
  return (
    <Input
      aria-label={label}
      inputMode="decimal"
      autoComplete="off"
      disabled={disabled}
      value={draft ?? bpsText(bps)}
      onFocus={(event: { currentTarget: { select: () => void } }) =>
        event.currentTarget.select()
      }
      onChange={(event: { target: { value: string } }) =>
        setDraft(event.target.value)
      }
      onBlur={commit}
      onKeyDown={(event: { key: string; preventDefault: () => void }) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape") setDraft(null);
      }}
      className="h-9 w-[4.5rem] px-2 text-right"
    />
  );
}

const RANGE_STYLE: CSSProperties = {
  accentColor: "var(--fusion-accent, var(--fusion-accent, #D0FF00))",
};

const FILLER_STYLE: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(-45deg, currentColor 0 2px, transparent 2px 7px)",
};

/**
 * Split editor built around a filler: rows only ever change themselves. Raising a row takes from the filler, lowering
 * gives back to it. Dragging the filler down shares it out to the unlocked rows in their current proportions.
 */
function FillSplit({
  ui,
  rows,
  values,
  onChange,
  fillerLabel,
  fillerHint,
  mustFill,
  locked,
  onToggleLock,
  onRemove,
}: {
  ui: Ui;
  rows: Array<{ id: string; label: ReactNode; swatch: string }>;
  values: number[];
  onChange: (next: number[]) => void;
  fillerLabel: string;
  fillerHint?: string;
  mustFill?: boolean;
  locked?: ReadonlySet<string>;
  onToggleLock?: (id: string) => void;
  onRemove?: (id: string) => void;
}) {
  const used = values.reduce((sum, v) => sum + v, 0);
  const filler = Math.max(0, 10_000 - used);
  const lockedIdx = new Set(
    rows.flatMap((row, i) => (locked?.has(row.id) ? [i] : [])),
  );
  const setRow = (i: number, bps: number) =>
    onChange(
      values.map((v, j) =>
        j === i ? Math.max(0, Math.min(v + filler, Math.round(bps))) : v,
      ),
    );
  // Every tick of a filler drag is computed from the values at drag start, so rounding never compounds and rows don't wobble.
  const dragBase = useRef<number[] | null>(null);
  const setFiller = (bps: number) => {
    const base = dragBase.current ?? values;
    const baseFiller = Math.max(
      0,
      10_000 - base.reduce((sum, v) => sum + v, 0),
    );
    onChange(
      spreadBps(
        base,
        baseFiller - Math.max(0, Math.min(10_000, Math.round(bps))),
        lockedIdx,
      ),
    );
  };
  const startDrag = () => {
    dragBase.current = values;
  };
  const endDrag = () => {
    dragBase.current = null;
  };
  const canSpread = filler > 0 && rows.some((_, i) => !lockedIdx.has(i));
  return (
    <div className="mt-3 space-y-3">
      <div
        aria-hidden="true"
        data-fusion-bar=""
        className="flex h-4 w-full overflow-hidden border border-white/15"
      >
        {rows.map((row, i) => (
          <span
            key={row.id}
            className={row.swatch}
            style={{
              width: `${values[i] / 100}%`,
              transition: "width 120ms linear",
            }}
          />
        ))}
        <span
          className={mustFill ? "text-[#F0B90B]" : "text-[#7C827C]"}
          style={{
            ...FILLER_STYLE,
            width: `${filler / 100}%`,
            transition: "width 120ms linear",
          }}
        />
      </div>
      <ul className="divide-y divide-white/[0.06]">
        {rows.map((row, i) => {
          const isLocked = lockedIdx.has(i);
          const label = typeof row.label === "string" ? row.label : row.id;
          return (
            <li
              key={row.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5"
            >
              <span className="flex min-w-[8rem] flex-1 items-center gap-2">
                <span
                  aria-hidden="true"
                  className={cx("h-3 w-3 shrink-0", row.swatch)}
                />
                <span className="min-w-0 break-words text-sm font-semibold">
                  {row.label}
                </span>
              </span>
              <input
                type="range"
                aria-label={label}
                min={0}
                max={10_000}
                step={50}
                value={values[i]}
                disabled={isLocked}
                onChange={(event: { target: { value: string } }) =>
                  setRow(i, Number(event.target.value))
                }
                className="order-last w-full sm:order-none sm:w-40"
                style={RANGE_STYLE}
              />
              <span className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label={`${label} −1%`}
                  disabled={isLocked || values[i] === 0}
                  onClick={() => setRow(i, values[i] - 100)}
                  className={cx(
                    "grid h-9 w-8 place-items-center border border-white/15 text-sm hover:border-white/30 disabled:opacity-40",
                    R_CTRL,
                  )}
                >
                  −
                </button>
                <PctInput
                  bps={values[i]}
                  label={`${label} %`}
                  disabled={isLocked}
                  onCommit={(bps) => setRow(i, bps)}
                />
                <button
                  type="button"
                  aria-label={`${label} +1%`}
                  disabled={isLocked || filler === 0}
                  onClick={() => setRow(i, values[i] + 100)}
                  className={cx(
                    "grid h-9 w-8 place-items-center border border-white/15 text-sm hover:border-white/30 disabled:opacity-40",
                    R_CTRL,
                  )}
                >
                  +
                </button>
                <span className="w-3 text-sm text-[#9BA19A]">%</span>
              </span>
              {onToggleLock ? (
                <button
                  type="button"
                  aria-pressed={isLocked}
                  aria-label={ui.t(isLocked ? "launch.unlock" : "launch.lock")}
                  title={ui.t(isLocked ? "launch.unlock" : "launch.lock")}
                  onClick={() => onToggleLock(row.id)}
                  className={cx(
                    "grid h-9 w-9 place-items-center border border-white/15 hover:border-white/30",
                    R_CTRL,
                  )}
                >
                  <Lock aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              ) : null}
              {onRemove ? (
                <button
                  type="button"
                  aria-label={ui.t("create.remove")}
                  onClick={() => onRemove(row.id)}
                  className={cx(
                    "grid h-9 w-9 place-items-center border border-white/15 hover:border-white/30",
                    R_CTRL,
                  )}
                >
                  <X aria-hidden="true" className="h-4 w-4" />
                </button>
              ) : null}
            </li>
          );
        })}
        <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
          <span className="flex min-w-[8rem] flex-1 items-center gap-2">
            <span
              aria-hidden="true"
              className={cx(
                "h-3 w-3 shrink-0 border border-white/15",
                mustFill ? "text-[#F0B90B]" : "text-[#7C827C]",
              )}
              style={FILLER_STYLE}
            />
            <span className="min-w-0">
              <span
                className={cx(
                  "block text-sm font-semibold",
                  mustFill && filler > 0 ? "text-[#F0B90B]" : undefined,
                )}
              >
                {fillerLabel}
              </span>
              {fillerHint ? (
                <span className="block text-xs leading-5 text-[#7C827C]">
                  {fillerHint}
                </span>
              ) : null}
            </span>
          </span>
          <input
            type="range"
            aria-label={fillerLabel}
            min={0}
            max={10_000}
            step={50}
            value={filler}
            disabled={!rows.length}
            onPointerDown={startDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onBlur={endDrag}
            onChange={(event: { target: { value: string } }) =>
              setFiller(Number(event.target.value))
            }
            className="order-last w-full sm:order-none sm:w-40"
            style={RANGE_STYLE}
          />
          <span className="font-mono text-sm font-bold">
            {bpsText(filler)}%
          </span>
          {mustFill ? (
            <Button
              data-fusion-btn={filler > 0 ? "primary" : "secondary"}
              size="sm"
              variant={filler > 0 ? "default" : "outline"}
              disabled={!canSpread}
              onClick={() => setFiller(0)}
            >
              {ui.t("launch.weights.spread", { pct: `${bpsText(filler)}%` })}
            </Button>
          ) : null}
        </li>
      </ul>
    </div>
  );
}

function ChipRow<T extends string | number>({
  label,
  value,
  options,
  onChange,
  format,
}: {
  label: string;
  value: T | null;
  options: T[];
  onChange: (next: T) => void;
  format?: (option: T) => string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <button
          key={String(option)}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cx(
            "h-9 min-w-[2.75rem] border border-white/15 px-3 font-mono text-sm hover:border-white/30",
            R_CTRL,
          )}
        >
          {format ? format(option) : String(option)}
        </button>
      ))}
    </div>
  );
}

const GROUPS: Group[] = ["bluechip", "stock", "graduate"];

// A section inside a unified panel: divided from the one above by a full-width rule.
function Section({
  children,
  className,
  first,
}: {
  children: ReactNode;
  className?: string;
  first?: boolean;
}) {
  return (
    <section
      data-fusion-split={first ? undefined : ""}
      className={cx(
        "p-4",
        first ? undefined : "border-t border-white/[0.08]",
        className,
      )}
    >
      {children}
    </section>
  );
}

function Issues({
  ui,
  codes,
  tone,
}: {
  ui: Ui;
  codes: string[];
  tone: "danger" | "warning";
}) {
  if (codes.length === 0) return null;
  return (
    <Alert tone={tone}>
      <ul className="space-y-1">
        {codes.map((code) => (
          <li key={code}>{ui.t(code)}</li>
        ))}
      </ul>
    </Alert>
  );
}

function CreateView({ ctx, onBack }: { ctx: Ctx; onBack: () => void }) {
  const { ui, snap, wallet } = ctx;
  const [saved] = useState(() => readLaunchDraft());
  const [form, setForm] = useState<CreateForm>(() =>
    saved?.form ? { ...defaultForm(snap), ...saved.form } : defaultForm(snap),
  );
  const [total, setTotal] = useState(saved?.total ?? LAUNCH_SIZE_DEFAULT);
  const [poolPct, setPoolPct] = useState(saved?.poolPct ?? LAUNCH_POOL_DEFAULT);
  const [symbolEdited, setSymbolEdited] = useState(
    saved?.symbolEdited ?? false,
  );
  const [mode, setMode] = useState<LaunchDraft["mode"]>(saved?.mode ?? "pick");
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const [stage, setStage] = useState(0);
  const [dir, setDir] = useState<1 | -1>(1);
  const formRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const [pickScope, setPickScope] = useState<"all" | "selected">("all");
  const [pickFilters, setPickFilters] = useState(NO_PICK_FILTERS);
  const [pickView, setPickView] = useState<ViewMode>("list");
  const [pickMenu, setPickMenu] = useState<"sort" | "filter" | null>(null);
  const pickToolbarRef = useRef<HTMLDivElement | null>(null);
  const pickViewportRef = useRef<HTMLDivElement | null>(null);
  const pickEndRef = useRef<HTMLDivElement | null>(null);
  const [image, setImage] = useState<{
    status: "idle" | "uploading" | "done" | "error";
    error?: string;
  }>(() => ({ status: saved?.form?.image ? "done" : "idle" }));
  const [sort, setSort] = useState<"cap" | "change" | "name">("cap");
  const [shown, setShown] = useState(PICKER_PAGE);
  const [rule, setRule] = useState<{
    size: number;
    group: Group | "all";
    weighting: "cap" | "equal";
    capBps: number;
  }>({ size: 5, group: "all", weighting: "cap", capBps: 0 });
  const [mining, setMining] = useState<{
    state: "idle" | "mining" | "found" | "unavailable";
    tried: number;
    salt?: Address;
    address?: Address;
  }>({ state: "idle", tried: 0 });
  const [created, setCreated] = useState<Address | null>(null);
  const cancelled = useRef(false);
  const tx = useTx(ctx);
  const plan = useMemo(() => buildPlan(snap, form), [snap, form]);
  const set = (patch: Partial<CreateForm>) =>
    setForm((prev) => ({ ...prev, ...patch }));

  const [draftState, setDraftState] = useState<"saved" | "session">("saved");
  const [confirmReset, setConfirmReset] = useState(false);
  const saveDraft = () => {
    const draft = { form, total, poolPct, symbolEdited, mode } as LaunchDraft;
    try {
      window.localStorage.setItem(LAUNCH_DRAFT, JSON.stringify(draft));
      return "saved" as const;
    } catch {
      // A large image preview can exceed the storage quota: keep everything else.
      try {
        window.localStorage.setItem(
          LAUNCH_DRAFT,
          JSON.stringify({ ...draft, form: { ...form, imagePreview: "" } }),
        );
        return "saved" as const;
      } catch {
        return "session" as const;
      }
    }
  };
  // Drafts autosave silently on every change.
  useEffect(() => {
    setDraftState(saveDraft());
  }, [form, total, poolPct, symbolEdited, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!confirmReset) return;
    const timer = setTimeout(() => setConfirmReset(false), 5000);
    return () => clearTimeout(timer);
  }, [confirmReset]);
  useEffect(() => {
    if (!pickMenu) return;
    const onDown = (event: MouseEvent) => {
      if (
        pickToolbarRef.current &&
        !pickToolbarRef.current.contains(event.target as Node)
      )
        setPickMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPickMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickMenu]);
  // Token image: preview locally, then pass it to the configured storage adapter.
  const pickImage = async (file: File) => {
    if (!ctx.backend.uploadImage) {
      setImage({status: "error", error: "err.modeNotConfigured"});
      return;
    }
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
      setImage({ status: "error", error: "launch.image.badType" });
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      setImage({ status: "error", error: "launch.image.tooBig" });
      return;
    }
    const preview = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    set({ imagePreview: preview, image: "" });
    setImage({ status: "uploading" });
    try {
      const uri = await ctx.backend.uploadImage(file);
      set({ image: uri });
      setImage({ status: "done" });
    } catch {
      setImage({ status: "error", error: "launch.image.failed" });
    }
  };

  // Prepare a synthetic identifier when the launch page opens.
  const startMining = async () => {
    if (!snap.factory.identityReady) {
      setMining({ state: "unavailable", tried: 0 });
      return;
    }
    cancelled.current = false;
    setMining({ state: "mining", tried: 0 });
    const salt = await ctx.backend.mineSalt(
      snap.factory,
      `${Date.now()}:${Math.random()}`,
      (tried) => setMining((prev) => ({ ...prev, tried })),
      () => cancelled.current,
    );
    if (!salt) {
      setMining({
        state: cancelled.current ? "idle" : "unavailable",
        tried: 0,
      });
      return;
    }
    setMining({
      state: "found",
      tried: 0,
      salt,
      address: ctx.backend.predictToken(snap.factory, salt),
    });
  };
  useEffect(() => {
    void startMining();
    return () => {
      cancelled.current = true;
    };
  }, []);

  const ticker = form.symbol.trim().toUpperCase();
  const tickerTaken =
    !!ticker &&
    snap.indexes.some((index) => index.symbol.toUpperCase() === ticker);
  const pickValues = form.picks.map((item) => pctToBps(item.weight));
  const setPickValues = (values: number[]) =>
    set({
      picks: form.picks.map((item, i) => ({
        ...item,
        weight: bpsText(values[i]),
      })),
    });
  const applyPicks = (rows: Array<{ asset: Address; bps: number }>) => {
    set({
      picks: rows
        .slice(0, MAX_ASSETS)
        .map((row) => ({ asset: row.asset, weight: bpsText(row.bps) })),
    });
    setLocked(new Set());
  };
  const togglePick = (asset: Address) => {
    const has = form.picks.some((item) => same(item.asset, asset));
    if (!has && form.picks.length >= MAX_ASSETS) return;
    set({
      picks: has
        ? form.picks.filter((item) => !same(item.asset, asset))
        : [...form.picks, { asset, weight: "0" }],
    });
    if (has)
      setLocked((prev) => {
        const next = new Set(prev);
        next.delete(low(asset));
        return next;
      });
  };
  const setName = (name: string) =>
    set(symbolEdited ? { name } : { name, symbol: suggestTicker(name) });
  const applySize = (nextTotal: string, nextPool: number) => {
    setTotal(nextTotal);
    setPoolPct(nextPool);
    set(sizeFields(nextTotal, nextPool, form.nav));
  };
  const feeValues = FEE_KEYS.map((key) => pctToBps(form[key]));
  const preset = (Object.keys(FEE_PRESETS) as FeePreset[]).find((id) =>
    (Object.keys(FEE_PRESETS[id]) as Array<keyof FeeFields>).every(
      (key) => pctToBps(FEE_PRESETS[id][key]) === pctToBps(form[key]),
    ),
  );
  const creatorBps = Math.max(
    0,
    10_000 - feeValues.reduce((sum, v) => sum + v, 0),
  );

  const assets = Object.values(snap.assets).filter((asset) => !isUsd(snap, asset.address));
  const eligible = (asset: AssetInfo) => !asset.issue && !!asset.pool;
  const q = query.trim().toLowerCase();
  const assetSearchIndex = assets.map((asset) => ({
    asset,
    searchText: [
      asset.symbol,
      asset.name,
      assetLongName(ui, asset),
      asset.address,
      asset.group,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase(),
  }));
  const matches = assetSearchIndex
    .filter(
      ({ asset }) =>
        (!pickFilters.groups.length ||
          pickFilters.groups.includes(asset.group)) &&
        (!pickFilters.eligibleOnly || eligible(asset)) &&
        (asset.marketCap ?? 0) >= pickFilters.minCap &&
        (!pickFilters.gainers || asset.change > 0),
    )
    .filter(
      ({ searchText }) =>
        !q ||
        searchText.includes(q),
    )
    .sort(
      (a, b) =>
        Number(eligible(b.asset)) - Number(eligible(a.asset)) ||
        (sort === "cap"
          ? (b.asset.marketCap ?? 0) - (a.asset.marketCap ?? 0)
          : sort === "change"
            ? b.asset.change - a.asset.change
            : a.asset.symbol.localeCompare(b.asset.symbol)),
    )
    .map(({ asset }) => asset);
  const full = form.picks.length >= MAX_ASSETS;

  const ranked = assets
    .filter(
      (asset) =>
        eligible(asset) &&
        (rule.group === "all" || asset.group === rule.group) &&
        (asset.marketCap ?? 0) > 0,
    )
    .sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0))
    .slice(0, rule.size);
  const ruleBps =
    rule.weighting === "equal"
      ? toBps(ranked.map(() => 1))
      : capWeights(
          ranked.map((asset) => asset.marketCap ?? 0),
          rule.capBps,
        );
  const ruleApplied =
    ranked.length > 0 &&
    ranked.length === form.picks.length &&
    ranked.every(
      (asset, i) =>
        same(form.picks[i].asset, asset.address) &&
        pctToBps(form.picks[i].weight) === ruleBps[i],
    );

  const copyable = snap.indexes.filter(
    (index) => !index.closed && index.assets.length > 0,
  );
  const copyRows = (index: IndexState) => {
    const parts = index.assets.map((asset, i) => ({
      asset,
      value: toNum(index.collateral[i] ?? 0n) * assetPrice(snap, asset),
    }));
    const keep = parts.filter((part) => {
      const info = snap.assets[low(part.asset)];
      return info && eligible(info);
    });
    const bps = toBps(keep.map((part) => part.value));
    return {
      rows: keep.map((part, i) => ({ asset: part.asset, bps: bps[i] })),
      skipped: parts.length - keep.length,
      bps: toBps(parts.map((part) => part.value)),
    };
  };

  const errorsBySection = plan.errors.map((code) => ({
    code,
    section: SECTION_OF_ERROR[code] ?? "fees",
  }));
  const goStage = (n: number) => {
    if (n === stage) return;
    setDir(n > stage ? 1 : -1);
    setStage(n);
    const el = formRef.current;
    if (el && el.getBoundingClientRect().top < 0)
      window.scrollTo({
        top: el.getBoundingClientRect().top + window.scrollY - 12,
        behavior: "smooth",
      });
  };
  const goSection = (section: LaunchSection | "summary") => {
    if (section !== "summary" && STAGE_OF[section] !== stage) {
      goStage(STAGE_OF[section]);
      setTimeout(() => scrollToSection(section), 450);
    } else scrollToSection(section);
  };
  const sectionBad = (section: LaunchSection) =>
    errorsBySection.some((item) => item.section === section);
  const ready = wallet.isConnected && !wallet.isWrongNetwork;
  const launch = () => {
    if (!wallet.isConnected) return ctx.connect();
    if (wallet.isWrongNetwork) return ctx.switchNetwork();
    const salt = mining.salt;
    if (!salt) return;
    void tx.run(
      async (onStep) => {
        setCreated(await ctx.backend.create(plan, form, salt, onStep));
        try {
          window.localStorage.removeItem(LAUNCH_DRAFT);
        } catch {
          /* nothing to clear */
        }
      },
      "toast.created",
      { ticker },
    );
  };
  const startOver = () => {
    setForm(defaultForm(snap));
    setImage({ status: "idle" });
    setPickFilters(NO_PICK_FILTERS);
    setPickScope("all");
    setTotal(LAUNCH_SIZE_DEFAULT);
    setPoolPct(LAUNCH_POOL_DEFAULT);
    setSymbolEdited(false);
    setMode("pick");
    setLocked(new Set());
  };

  const pickScoped = matches.filter(
    (asset) =>
      pickScope === "all" ||
      form.picks.some((item) => same(item.asset, asset.address)),
  );
  useEffect(() => {
    setShown(PICKER_PAGE);
  }, [query, pickFilters, pickScope, sort]);
  useEffect(() => {
    const root = pickViewportRef.current;
    const end = pickEndRef.current;
    if (!root || !end || pickScoped.length <= shown) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShown((current) =>
            Math.min(current + PICKER_PAGE, pickScoped.length),
          );
        }
      },
      { root, rootMargin: "160px 0px" },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [pickScoped.length, shown]);

  if (created) {
    return (
      <Panel className="flex flex-col items-start gap-3" role="status">
        <Sparkles aria-hidden="true" className={cx("h-6 w-6", ACCENT_TEXT)} />
        <h2 className="text-xl font-black">
          {ui.t("create.doneTitle", { ticker })}
        </h2>
        <p className="text-sm leading-6 text-[#9BA19A]">
          {ui.t("create.doneBody")}
        </p>
        <div className="flex flex-wrap gap-2">
          {created !== ZERO_ADDRESS ? (
            <Button data-fusion-btn="primary" onClick={() => ctx.open(created)}>
              {ui.t("create.openIndex")}
            </Button>
          ) : null}
          <Button
            data-fusion-btn="secondary"
            variant="outline"
            onClick={() => {
              setCreated(null);
              startOver();
              setMining({ state: "idle", tried: 0 });
              void startMining();
            }}
          >
            {ui.t("create.another")}
          </Button>
        </div>
      </Panel>
    );
  }

  const launchLabel = !wallet.isConnected
    ? ui.t("wallet.connect")
    : wallet.isWrongNetwork
      ? ui.t("wallet.switch")
      : ui.t("create.launch");
  const launchDisabled =
    ready && (!plan.ok || mining.state !== "found" || txBusy(tx.state));
  const secTitle = (n: number, key: LaunchSection, right?: ReactNode) => (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex items-start gap-2">
        <FusionMark className="mt-0.5 h-5 w-5 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
        <h3 className="text-base font-bold leading-snug">
          <SecNo n={n} />
          {ui.t(`launch.sec.${key}`)}
          {sectionBad(key) ? (
            <span
              aria-hidden="true"
              className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]"
            />
          ) : null}
        </h3>
      </div>
      {right}
    </div>
  );
  const pickRows = form.picks.map((item, i) => ({
    id: low(item.asset),
    label: assetName(ui, snap.assets[low(item.asset)]),
    swatch: SHADES[i % SHADES.length],
  }));

  const stepNames = LAUNCH_STEPS.map((key) => ui.t(`launch.step.${key}`));
  const stepAnim = {
    animation: `${dir > 0 ? "h-step-next" : "h-step-prev"} .42s cubic-bezier(.2,.8,.2,1) both`,
  };
  const PickSortIcon = PICK_SORT_ICONS[sort];
  const pickFilterCount =
    pickFilters.groups.length +
    (pickFilters.eligibleOnly ? 1 : 0) +
    (pickFilters.minCap ? 1 : 0) +
    (pickFilters.gainers ? 1 : 0);
  const toolBtn = TOOL_BTN;
  const links: Array<{
    key: LinkKey;
    icon: typeof Globe;
    placeholder: string;
  }> = [
    { key: "website", icon: Globe, placeholder: "https://" },
    { key: "twitter", icon: Twitter, placeholder: "https://x.com/…" },
    { key: "telegram", icon: Send, placeholder: "https://t.me/…" },
    { key: "github", icon: Github, placeholder: "https://github.com/…" },
    { key: "youtube", icon: Youtube, placeholder: "https://youtube.com/…" },
    { key: "debox", icon: MessageCircle, placeholder: "https://debox.pro/…" },
  ];

  return (
    <div
      ref={formRef}
      className={cx(
        R_PANEL,
        "min-w-0 overflow-hidden border border-white/[0.08] bg-[#0A0C0B]",
      )}
    >
      <style>
        {
          "@keyframes h-step-next{from{opacity:0;transform:translateX(32px)}to{opacity:1;transform:none}}@keyframes h-step-prev{from{opacity:0;transform:translateX(-32px)}to{opacity:1;transform:none}}@keyframes h-rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}@media (prefers-reduced-motion:reduce){[data-fusion-step]{animation:none!important}}"
        }
      </style>
      <Section first>
        <div className="flex items-center gap-2">
          <FusionMark className="h-6 w-6 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
          <h2 className="text-2xl font-black leading-tight">
            {ui.t("create.title")}
          </h2>
        </div>
        <div className="mt-4">
          <nav
            aria-label={ui.t("launch.stepsLabel")}
            className="grid gap-1.5"
            style={{
              gridTemplateColumns: `repeat(${LAUNCH_STEPS.length}, minmax(0, 1fr))`,
            }}
          >
            {LAUNCH_STEPS.map((key, n) => {
              const bad = errorsBySection.some(
                (item) => STAGE_OF[item.section] === n,
              );
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => goStage(n)}
                  aria-current={n === stage ? "step" : undefined}
                  aria-label={`${String(n + 1).padStart(2, "0")} ${stepNames[n]}`}
                  className="group flex min-h-[44px] min-w-0 flex-col gap-1.5 text-left lg:min-h-0"
                >
                  <span
                    data-fusion-bar=""
                    className={cx(
                      "block h-1.5 w-full transition-colors",
                      n <= stage
                        ? "bg-[var(--fusion-accent,#D0FF00)]"
                        : "bg-white/10 group-hover:bg-white/25",
                    )}
                  />
                  <span
                    className={cx(
                      "flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-bold uppercase tracking-wider",
                      n === stage
                        ? "text-white"
                        : "text-[#7C827C] group-hover:text-white",
                    )}
                  >
                    <span className={n <= stage ? ACCENT_TEXT : undefined}>
                      {String(n + 1).padStart(2, "0")}
                    </span>
                    <span className="hidden truncate sm:inline">
                      {stepNames[n]}
                    </span>
                    {bad && n !== stage && n < stage ? (
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 bg-[#F0B90B]"
                      />
                    ) : null}
                  </span>
                </button>
              );
            })}
          </nav>
          <p className="mt-2 font-mono text-xs font-bold uppercase tracking-wider sm:hidden">
            <span className={ACCENT_TEXT}>
              {String(stage + 1).padStart(2, "0")}
            </span>{" "}
            {stepNames[stage]}
            <span className="text-[#7C827C]">
              {" "}
              / {String(LAUNCH_STEPS.length).padStart(2, "0")}
            </span>
          </p>
        </div>
      </Section>

      <div key={`step-${stage}`} data-fusion-step="" style={stepAnim}>
        {stage === 0 ? (
          <Section className="space-y-5">
            <div id="launch-identity" className="space-y-5">
              {secTitle(1, "identity")}
              <div className="flex flex-wrap items-start gap-4">
                <label
                  htmlFor="launch-image"
                  className={cx(
                    "relative grid h-28 w-28 shrink-0 cursor-pointer place-items-center overflow-hidden border-2 border-dashed",
                    form.imagePreview
                      ? "border-white/15"
                      : "border-white/30 hover:border-white/60",
                  )}
                >
                  {form.imagePreview ? (
                    <img
                      src={form.imagePreview}
                      alt=""
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="flex flex-col items-center gap-1 px-2 text-center text-xs text-[#9BA19A]">
                      <ImagePlus aria-hidden="true" className="h-6 w-6" />
                      {ui.t("launch.image.choose")}
                    </span>
                  )}
                  {image.status === "uploading" ? (
                    <span className="absolute inset-0 grid place-items-center bg-black/60 font-mono text-[11px]">
                      {ui.t("launch.image.uploading")}
                    </span>
                  ) : null}
                </label>
                <input
                  id="launch-image"
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  className="sr-only"
                  onChange={(event: {
                    target: { files: FileList | null; value: string };
                  }) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) void pickImage(file);
                  }}
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="text-sm font-semibold">
                    {ui.t("launch.image.label")}{" "}
                    <span className={ACCENT_TEXT}>*</span>
                  </p>
                  <p className="text-xs leading-5 text-[#9BA19A]">
                    {ui.t("launch.image.hint")}
                  </p>
                  {image.status === "error" ? (
                    <p className="text-xs text-[#FF9AA6]">
                      {ui.t(image.error ?? "launch.image.failed")}
                    </p>
                  ) : null}
                  {form.image ? (
                    <p className="break-all font-mono text-[11px] text-[#7C827C]">
                      <Check
                        aria-hidden="true"
                        className={cx("mr-1 inline h-3 w-3", ACCENT_TEXT)}
                      />
                      {form.image}
                    </p>
                  ) : null}
                  <div className="flex gap-2 pt-1">
                    <label
                      htmlFor="launch-image"
                      className={cx(
                        "inline-flex h-8 cursor-pointer items-center gap-1.5 border border-white/15 px-3 text-xs font-semibold hover:border-white/30",
                        R_CTRL,
                      )}
                    >
                      <ImagePlus aria-hidden="true" className="h-3.5 w-3.5" />
                      {ui.t(
                        form.imagePreview
                          ? "launch.image.replace"
                          : "launch.image.choose",
                      )}
                    </label>
                    {form.imagePreview ? (
                      <button
                        type="button"
                        onClick={() => {
                          set({ image: "", imagePreview: "" });
                          setImage({ status: "idle" });
                        }}
                        className={cx(
                          "inline-flex h-8 items-center gap-1.5 border border-white/15 px-3 text-xs font-semibold hover:border-white/30",
                          R_CTRL,
                        )}
                      >
                        <X aria-hidden="true" className="h-3.5 w-3.5" />
                        {ui.t("launch.image.remove")}
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <Field
                  id="fusion-create-name"
                  label={`${ui.t("launch.tokenName")} *`}
                  value={form.name}
                  onChange={setName}
                  inputMode="text"
                  maxLength={32}
                />
                <Field
                  id="fusion-create-symbol"
                  label={`${ui.t("launch.tokenSymbol")} *`}
                  hint={
                    tickerTaken
                      ? ui.t("launch.symbolTaken")
                      : symbolEdited
                        ? ui.t("launch.symbolRule")
                        : ui.t("launch.symbolSuggested")
                  }
                  value={form.symbol}
                  onChange={(symbol) => {
                    setSymbolEdited(symbol !== "");
                    set({
                      symbol: Array.from(symbol.replace(/\s/g, ""))
                        .slice(0, 10)
                        .join(""),
                    });
                  }}
                  inputMode="text"
                />
              </div>
              <div>
                <label
                  htmlFor="fusion-create-description"
                  className="text-xs text-[#9BA19A]"
                >
                  {ui.t("launch.tokenDescription")}
                </label>
                <textarea
                  id="fusion-create-description"
                  rows={3}
                  maxLength={500}
                  value={form.description}
                  onChange={(event: { target: { value: string } }) =>
                    set({ description: event.target.value })
                  }
                  className={cx(
                    "mt-1 w-full resize-y border border-white/15 bg-black/50 px-3 py-2 text-sm text-white outline-none focus:border-[var(--fusion-accent,#D0FF00)]",
                    R_CTRL,
                  )}
                />
              </div>
              <div>
                <p className="text-xs text-[#9BA19A]">{ui.t("launch.links")}</p>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  {links.map(({ key, icon: Icon, placeholder }) => (
                    <div key={key}>
                      <label
                        className={cx(
                          "flex h-11 items-center gap-2 border bg-black/50 pl-3",
                          R_CTRL,
                          linkBad(form[key])
                            ? "border-[#F6465D]/60"
                            : "border-white/15 focus-within:border-[var(--fusion-accent,#D0FF00)]",
                        )}
                      >
                        <Icon
                          aria-hidden="true"
                          className="h-4 w-4 shrink-0 text-[#9BA19A]"
                        />
                        <span className="sr-only">
                          {ui.t(`launch.link.${key}`)}
                        </span>
                        <input
                          type="url"
                          inputMode="url"
                          autoComplete="off"
                          placeholder={`${ui.t(`launch.link.${key}`)} · ${placeholder}`}
                          value={form[key]}
                          onChange={(event: { target: { value: string } }) =>
                            set({
                              [key]: event.target.value,
                            } as Partial<CreateForm>)
                          }
                          className="h-full min-w-0 flex-1 border-0 bg-transparent pr-3 text-sm text-white outline-none"
                          style={{
                            border: 0,
                            background: "transparent",
                            boxShadow: "none",
                          }}
                        />
                      </label>
                      {linkBad(form[key]) ? (
                        <p className="mt-1 text-xs text-[#FF9AA6]">
                          {ui.t("launch.linkBad")}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </Section>
        ) : null}

        {stage === 1 ? (
          <>
            <Section>
              <div id="launch-assets">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <div className="flex items-start gap-2">
                    <FusionMark className="mt-0.5 h-5 w-5 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
                    <h3
                      className="text-base font-bold leading-snug"
                      title={ui.t("create.pickHint", { max: MAX_ASSETS })}
                    >
                      <SecNo n={2} />
                      {ui.t("launch.sec.assets")}
                      {sectionBad("assets") ? (
                        <span
                          aria-hidden="true"
                          className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]"
                        />
                      ) : null}
                    </h3>
                  </div>
                  <span
                    className={cx(
                      "font-mono text-xs font-bold",
                      full ? ACCENT_TEXT : "text-[#9BA19A]",
                    )}
                  >
                    {ui.t("launch.picked", {
                      n: form.picks.length,
                      max: MAX_ASSETS,
                    })}
                  </span>
                  <span className="ml-auto flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      aria-pressed={mode === "index"}
                      onClick={() =>
                        setMode(mode === "index" ? "pick" : "index")
                      }
                      className={toolBtn}
                    >
                      <Landmark aria-hidden="true" className="h-3.5 w-3.5" />
                      {ui.t("launch.mode.index")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={mode === "copy"}
                      onClick={() => setMode(mode === "copy" ? "pick" : "copy")}
                      className={toolBtn}
                    >
                      <Layers aria-hidden="true" className="h-3.5 w-3.5" />
                      {ui.t("launch.mode.copy")}
                    </button>
                  </span>
                </div>
                {mode === "index" ? (
                  <div className="mt-3 space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <p className="mb-1.5 text-xs text-[#9BA19A]">
                          {ui.t("launch.index.size")}
                        </p>
                        <ChipRow
                          label={ui.t("launch.index.size")}
                          value={rule.size}
                          options={INDEX_SIZES}
                          onChange={(size) => setRule({ ...rule, size })}
                          format={(n) => ui.t("launch.index.top", { n })}
                        />
                      </div>
                      <div>
                        <p className="mb-1.5 text-xs text-[#9BA19A]">
                          {ui.t("launch.index.universe")}
                        </p>
                        <ChipRow
                          label={ui.t("launch.index.universe")}
                          value={rule.group}
                          options={["all", ...GROUPS] as Array<Group | "all">}
                          onChange={(group) => setRule({ ...rule, group })}
                          format={(g) =>
                            g === "all"
                              ? ui.t("launch.all")
                              : ui.t(`group.${g}`)
                          }
                        />
                      </div>
                      <div>
                        <p className="mb-1.5 text-xs text-[#9BA19A]">
                          {ui.t("launch.index.weighting")}
                        </p>
                        <ChipRow
                          label={ui.t("launch.index.weighting")}
                          value={rule.weighting}
                          options={["cap", "equal"] as Array<"cap" | "equal">}
                          onChange={(weighting) =>
                            setRule({ ...rule, weighting })
                          }
                          format={(w) =>
                            ui.t(
                              w === "cap"
                                ? "launch.index.byCap"
                                : "launch.index.equal",
                            )
                          }
                        />
                      </div>
                      {rule.weighting === "cap" ? (
                        <div>
                          <p className="mb-1.5 text-xs text-[#9BA19A]">
                            {ui.t("launch.index.cap")}
                          </p>
                          <ChipRow
                            label={ui.t("launch.index.cap")}
                            value={rule.capBps}
                            options={INDEX_CAPS_BPS.filter(
                              (c) => c === 0 || c * rule.size >= 10_000,
                            )}
                            onChange={(capBps) => setRule({ ...rule, capBps })}
                            format={(c) =>
                              c === 0
                                ? ui.t("launch.index.noCap")
                                : `${c / 100}%`
                            }
                          />
                        </div>
                      ) : null}
                    </div>
                    {ranked.length === 0 ? (
                      <p className="text-sm text-[#9BA19A]">
                        {ui.t("launch.index.empty")}
                      </p>
                    ) : (
                      <ol className="divide-y divide-white/[0.06] border border-white/10">
                        {ranked.map((asset, i) => (
                          <li
                            key={asset.address}
                            className="grid grid-cols-[24px_minmax(0,1fr)_auto_64px] items-center gap-3 px-3 py-2 text-sm"
                          >
                            <span className="font-mono text-xs text-[#7C827C]">
                              {i + 1}
                            </span>
                            <span className="min-w-0 truncate font-semibold">
                              {asset.symbol}{" "}
                              <span className="font-normal text-[#7C827C]">
                                {assetLongName(ui, asset)}
                              </span>
                            </span>
                            <span className="font-mono text-xs text-[#9BA19A]">
                              {assetPriceText(asset.price)}
                            </span>
                            <span className="text-right font-mono font-bold">
                              {bpsText(ruleBps[i])}%
                            </span>
                          </li>
                        ))}
                      </ol>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs leading-5 text-[#7C827C]">
                        {ui.t("launch.index.note")}
                      </p>
                      <Button
                        data-fusion-btn="primary"
                        size="sm"
                        disabled={ranked.length === 0 || ruleApplied}
                        onClick={() =>
                          applyPicks(
                            ranked.map((asset, i) => ({
                              asset: asset.address,
                              bps: ruleBps[i],
                            })),
                          )
                        }
                      >
                        {ruleApplied
                          ? ui.t("launch.index.applied")
                          : ui.t("launch.index.use", { n: ranked.length })}
                      </Button>
                    </div>
                  </div>
                ) : null}
                {mode === "copy" ? (
                  <div className="mt-3 space-y-2">
                    <p className="text-xs leading-5 text-[#9BA19A]">
                      {ui.t("launch.copy.hint")}
                    </p>
                    <ul className="divide-y divide-white/[0.06] border border-white/10">
                      {copyable.map((index) => {
                        const copy = copyRows(index);
                        return (
                          <li
                            key={index.token}
                            className="flex flex-wrap items-center gap-3 px-3 py-2.5"
                          >
                            <span className="min-w-[7rem] flex-1">
                              <span className="block text-sm font-semibold">
                                {index.symbol}{" "}
                                <span className="font-normal text-[#7C827C]">
                                  {indexName(ui, index)}
                                </span>
                              </span>
                              <span className="mt-1.5 block w-full max-w-[220px]">
                                <BasketBar
                                  weights={copy.bps.map((b) => b / 10_000)}
                                />
                              </span>
                              {copy.skipped ? (
                                <span className="mt-1 block text-xs text-[#F0B90B]">
                                  {ui.t("launch.copy.skipped", {
                                    n: copy.skipped,
                                  })}
                                </span>
                              ) : null}
                            </span>
                            <span className="text-xs text-[#7C827C]">
                              {ui.t("create.reviewBasketValue", {
                                n: index.assets.length,
                              })}
                            </span>
                            <Button
                              data-fusion-btn="secondary"
                              size="sm"
                              variant="outline"
                              disabled={!copy.rows.length}
                              onClick={() => {
                                applyPicks(copy.rows);
                                setMode("pick");
                              }}
                            >
                              {ui.t("launch.copy.use")}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : null}
                <div className="mt-3 flex items-center gap-2">
                  <div
                    role="group"
                    aria-label={ui.t("launch.sec.assets")}
                    className="flex shrink-0 gap-1"
                  >
                    {(["all", "selected"] as const).map((id) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={pickScope === id}
                        onClick={() => setPickScope(id)}
                        className={toolBtn}
                      >
                        {id === "all" ? (
                          <Layers aria-hidden="true" className="h-3.5 w-3.5" />
                        ) : (
                          <Check aria-hidden="true" className="h-3.5 w-3.5" />
                        )}
                        {ui.t(`launch.pickScope.${id}`)}
                        {id === "selected" ? (
                          <span className="font-bold">{form.picks.length}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                  {form.picks.length ? (
                    <div
                      aria-label={ui.t("launch.selected")}
                      className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto"
                    >
                      {form.picks.map((item, i) => {
                        const info = snap.assets[low(item.asset)];
                        return (
                          <button
                            key={item.asset}
                            type="button"
                            onClick={() => togglePick(item.asset)}
                            title={`${ui.t("create.remove")}: ${info?.symbol ?? ""}`}
                            className="flex h-9 shrink-0 items-center gap-1.5 border border-white/15 bg-black/30 pl-1 pr-1.5 font-mono text-xs font-bold hover:border-white/30"
                          >
                            <span
                              aria-hidden="true"
                              className={cx(
                                "h-full w-1",
                                SHADES[i % SHADES.length],
                              )}
                            />
                            {info?.symbol ?? "?"}
                            <X
                              aria-hidden="true"
                              className="h-3 w-3 text-[#9BA19A]"
                            />
                            <span className="sr-only">
                              {ui.t("create.remove")}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
                <div
                  ref={pickToolbarRef}
                  className="relative mt-2 flex flex-wrap items-center gap-2"
                >
                  <Input
                    aria-label={ui.t("launch.searchLabel")}
                    placeholder={ui.t("launch.search", { n: assets.length })}
                    autoComplete="off"
                    value={query}
                    onChange={(event: { target: { value: string } }) => {
                      setQuery(event.target.value);
                      setShown(PICKER_PAGE);
                    }}
                    className="h-9 min-w-[180px] flex-1"
                  />
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={pickMenu === "sort"}
                    onClick={() =>
                      setPickMenu(pickMenu === "sort" ? null : "sort")
                    }
                    className={toolBtn}
                  >
                    <ArrowDownUp aria-hidden="true" className="h-3.5 w-3.5" />
                    <PickSortIcon
                      aria-hidden="true"
                      className={cx("h-3.5 w-3.5", ACCENT_TEXT)}
                    />
                    {ui.t(`launch.sort.${sort}`)}
                    <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={pickMenu === "filter"}
                    onClick={() =>
                      setPickMenu(pickMenu === "filter" ? null : "filter")
                    }
                    className={toolBtn}
                  >
                    <SlidersHorizontal
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                    />
                    {ui.t("discover.filters")}
                    {pickFilterCount ? (
                      <span className="grid h-5 min-w-[20px] place-items-center bg-[var(--fusion-accent,#D0FF00)] px-1 text-[11px] font-black text-[#070808]">
                        {pickFilterCount}
                      </span>
                    ) : null}
                  </button>
                  <div
                    role="group"
                    aria-label={ui.t("discover.view")}
                    className="flex h-11 items-center border border-white/15 bg-black/30 lg:h-9"
                  >
                    <button
                      type="button"
                      aria-pressed={pickView === "list"}
                      aria-label={ui.t("discover.viewList")}
                      onClick={() => setPickView("list")}
                      className={cx(
                        "-my-px grid h-11 w-11 place-items-center lg:h-9 lg:w-9",
                        pickView === "list"
                          ? ACCENT_TEXT
                          : "text-[#9BA19A] hover:text-white",
                      )}
                    >
                      <LayoutList aria-hidden="true" className="h-4 w-4" />
                    </button>
                    <span aria-hidden="true" className="h-4 w-px bg-white/15" />
                    <button
                      type="button"
                      aria-pressed={pickView === "grid"}
                      aria-label={ui.t("discover.viewGrid")}
                      onClick={() => setPickView("grid")}
                      className={cx(
                        "-my-px grid h-11 w-11 place-items-center lg:h-9 lg:w-9",
                        pickView === "grid"
                          ? ACCENT_TEXT
                          : "text-[#9BA19A] hover:text-white",
                      )}
                    >
                      <LayoutGrid aria-hidden="true" className="h-4 w-4" />
                    </button>
                  </div>
                  {pickMenu === "sort" ? (
                    <div
                      role="menu"
                      className="absolute right-0 top-full z-30 mt-2 w-[220px] border-2 border-white/80 bg-[#0A0C0B] p-1 shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
                    >
                      {(["cap", "change", "name"] as const).map((key) => {
                        const Icon = PICK_SORT_ICONS[key];
                        return (
                          <button
                            key={key}
                            type="button"
                            role="menuitemradio"
                            aria-checked={sort === key}
                            onClick={() => {
                              setSort(key);
                              setPickMenu(null);
                            }}
                            className={cx(
                              "flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm font-semibold hover:bg-white/[0.06]",
                              sort === key && ACCENT_TEXT,
                            )}
                          >
                            <Icon
                              aria-hidden="true"
                              className="h-4 w-4 shrink-0"
                            />
                            <span className="flex-1">
                              {ui.t(`launch.sort.${key}`)}
                            </span>
                            {sort === key ? (
                              <Check aria-hidden="true" className="h-4 w-4" />
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  {pickMenu === "filter" ? (
                    <div
                      role="dialog"
                      aria-label={ui.t("discover.filters")}
                      className="fixed inset-x-0 bottom-0 z-50 max-h-[85vh] overflow-y-auto border-t-2 border-white/80 bg-[#0A0C0B] sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-full sm:mt-2 sm:w-[360px] sm:border-2 sm:shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
                        <span className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                          <SlidersHorizontal
                            aria-hidden="true"
                            className="h-4 w-4"
                          />
                          {ui.t("discover.filters")}
                        </span>
                        <button
                          type="button"
                          aria-label={ui.t("common.close")}
                          onClick={() => setPickMenu(null)}
                          className="grid h-8 w-8 place-items-center text-[#9BA19A] hover:text-white"
                        >
                          <X aria-hidden="true" className="h-4 w-4" />
                        </button>
                      </div>
                      <div className="space-y-4 p-4">
                        <FilterRow icon={Layers} label={ui.t("launch.filter")}>
                          <div className="flex flex-wrap gap-1.5">
                            {GROUPS.map((group) => (
                              <button
                                key={group}
                                type="button"
                                aria-pressed={pickFilters.groups.includes(
                                  group,
                                )}
                                onClick={() =>
                                  setPickFilters({
                                    ...pickFilters,
                                    groups: pickFilters.groups.includes(group)
                                      ? pickFilters.groups.filter(
                                          (g) => g !== group,
                                        )
                                      : [...pickFilters.groups, group],
                                  })
                                }
                                className={cx(
                                  "h-9 border border-white/15 px-3 text-sm hover:border-white/30",
                                  R_CTRL,
                                )}
                              >
                                {ui.t(`group.${group}`)}
                              </button>
                            ))}
                          </div>
                        </FilterRow>
                        <FilterRow
                          icon={Landmark}
                          label={ui.t("launch.sort.cap")}
                        >
                          <ChipRow
                            label={ui.t("launch.sort.cap")}
                            value={pickFilters.minCap}
                            options={[0, 1e8, 1e9, 1e10]}
                            onChange={(minCap) =>
                              setPickFilters({ ...pickFilters, minCap })
                            }
                            format={(n) =>
                              n ? `$${ui.f.big(n)}+` : ui.t("filter.any")
                            }
                          />
                        </FilterRow>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <button
                            type="button"
                            aria-pressed={pickFilters.eligibleOnly}
                            onClick={() =>
                              setPickFilters({
                                ...pickFilters,
                                eligibleOnly: !pickFilters.eligibleOnly,
                              })
                            }
                            className={cx(
                              "flex h-10 items-center gap-2 border border-white/15 px-3 text-sm font-semibold hover:border-white/30",
                              R_CTRL,
                            )}
                          >
                            <Check aria-hidden="true" className="h-4 w-4" />
                            {ui.t("launch.filter.eligible")}
                          </button>
                          <button
                            type="button"
                            aria-pressed={pickFilters.gainers}
                            onClick={() =>
                              setPickFilters({
                                ...pickFilters,
                                gainers: !pickFilters.gainers,
                              })
                            }
                            className={cx(
                              "flex h-10 items-center gap-2 border border-white/15 px-3 text-sm font-semibold hover:border-white/30",
                              R_CTRL,
                            )}
                          >
                            <TrendingUp
                              aria-hidden="true"
                              className="h-4 w-4"
                            />
                            {ui.t("launch.filter.gainers")}
                          </button>
                        </div>
                      </div>
                      <div className="sticky bottom-0 flex items-center gap-2 border-t border-white/10 bg-[#0A0C0B] px-4 py-3">
                        <Button
                          data-fusion-btn="secondary"
                          variant="outline"
                          disabled={!pickFilterCount}
                          onClick={() => setPickFilters(NO_PICK_FILTERS)}
                        >
                          <RefreshCw aria-hidden="true" className="h-4 w-4" />
                          {ui.t("filter.reset")}
                        </Button>
                        <Button
                          data-fusion-btn="primary"
                          className="flex-1"
                          onClick={() => setPickMenu(null)}
                        >
                          {ui.t("launch.filter.show", {
                            n: ui.f.int(pickScoped.length),
                          })}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>

                <div
                  role="list"
                  ref={pickViewportRef}
                  className={cx(
                    "mt-3 max-h-[460px] overflow-y-auto border border-white/10",
                    pickView === "grid" &&
                      "grid grid-cols-2 gap-2 p-2 sm:grid-cols-3 lg:grid-cols-4",
                  )}
                >
                  {pickScoped.length === 0 ? (
                    <p className="col-span-full p-4 text-sm text-[#9BA19A]">
                      {ui.t(
                        pickScope === "selected"
                          ? "launch.weights.empty"
                          : "launch.noMatch",
                      )}
                    </p>
                  ) : null}
                  {pickScoped.slice(0, shown).map((asset) => {
                    const picked = form.picks.some((item) =>
                      same(item.asset, asset.address),
                    );
                    const blocked = !eligible(asset);
                    const off = blocked || (!picked && full);
                    const box = (
                      <span
                        aria-hidden="true"
                        className={cx(
                          "grid h-4 w-4 shrink-0 place-items-center border",
                          picked
                            ? cx(
                                ACCENT_BORDER,
                                "bg-[var(--fusion-accent,#D0FF00)] text-[#070808]",
                              )
                            : "border-white/30",
                        )}
                      >
                        {picked ? <Check className="h-3 w-3" /> : null}
                      </span>
                    );
                    if (pickView === "grid") {
                      return (
                        <button
                          key={asset.address}
                          type="button"
                          role="checkbox"
                          aria-checked={picked}
                          disabled={off}
                          onClick={() => togglePick(asset.address)}
                          className={cx(
                            "flex flex-col gap-2 border p-2.5 text-left",
                            R_CTRL,
                            picked
                              ? cx(ACCENT_BORDER, "bg-white/[0.06]")
                              : "border-white/10 hover:border-white/25",
                            off && "cursor-not-allowed opacity-50",
                          )}
                        >
                          <span className="flex items-center justify-between gap-2">
                            <TokenAvatar
                              seed={asset.address}
                              symbol={asset.symbol}
                              size="sm"
                              src={asset.logoURI}
                            />
                            {box}
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-bold">
                              {asset.symbol}
                            </span>
                            <span className="block truncate text-[11px] text-[#7C827C]">
                              {blocked
                                ? ui.t(
                                    `eligibility.${asset.issue ?? "loading"}`,
                                  )
                                : assetLongName(ui, asset)}
                            </span>
                          </span>
                          <span className="flex items-center justify-between font-mono text-[11px]">
                            <span className="text-[#9BA19A]">
                              {assetPriceText(asset.price)}
                            </span>
                            <span
                              className={
                                asset.change >= 0 ? ui.upText : ui.downText
                              }
                            >
                              {ui.f.pct(asset.change)}
                            </span>
                          </span>
                        </button>
                      );
                    }
                    return (
                      <button
                        key={asset.address}
                        type="button"
                        role="checkbox"
                        aria-checked={picked}
                        disabled={off}
                        onClick={() => togglePick(asset.address)}
                        className={cx(
                          "grid w-full grid-cols-[20px_28px_minmax(0,1fr)_auto] items-center gap-3 border-b border-white/[0.06] px-3 py-2 text-left last:border-b-0 sm:grid-cols-[20px_28px_minmax(0,1fr)_96px_72px]",
                          picked ? "bg-white/[0.06]" : "hover:bg-white/[0.03]",
                          off && "cursor-not-allowed opacity-50",
                        )}
                      >
                        {box}
                        <TokenAvatar
                          seed={asset.address}
                          symbol={asset.symbol}
                          size="xs"
                          src={asset.logoURI}
                        />
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-semibold">
                            {asset.symbol}
                          </span>
                          <span className="block truncate text-xs text-[#7C827C]">
                            {blocked
                              ? ui.t(`eligibility.${asset.issue ?? "loading"}`)
                              : `${assetLongName(ui, asset)} · ${ui.t(`group.${asset.group}`)}`}
                          </span>
                        </span>
                        <span className="text-right font-mono text-xs text-[#9BA19A]">
                          {assetPriceText(asset.price)}
                        </span>
                        <span
                          className={cx(
                            "hidden text-right font-mono text-xs sm:block",
                            asset.change >= 0 ? ui.upText : ui.downText,
                          )}
                        >
                          {ui.f.pct(asset.change)}
                        </span>
                      </button>
                    );
                  })}
                  {pickScoped.length > shown ? (
                    <div
                      ref={pickEndRef}
                      aria-hidden="true"
                      className="col-span-full h-2"
                    />
                  ) : null}
                </div>
                <p className="mt-2 text-xs leading-5 text-[#7C827C]">
                  {ui.t("create.eligibilityRule")}
                </p>
              </div>
            </Section>
            {form.picks.length ? (
              <div
                style={{
                  animation: "h-rise .35s cubic-bezier(.2,.8,.2,1) both",
                }}
              >
                <Section>
                  <div id="launch-weights">
                    <div className="flex items-start gap-2">
                      <FusionMark className="mt-0.5 h-5 w-5 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
                      <h3 className="text-base font-bold leading-snug">
                        {ui.t("launch.sec.weights")}
                        {sectionBad("weights") ? (
                          <span
                            aria-hidden="true"
                            className="ml-2 inline-block h-2 w-2 translate-y-[-2px] bg-[#F0B90B]"
                          />
                        ) : null}
                      </h3>
                    </div>
                    <p className="mt-1 text-xs leading-5 text-[#9BA19A]">
                      {ui.t("launch.weights.hint")}
                    </p>
                    <FillSplit
                      ui={ui}
                      rows={pickRows}
                      values={pickValues}
                      onChange={setPickValues}
                      mustFill
                      fillerLabel={ui.t("launch.weights.unassigned")}
                      fillerHint={ui.t("launch.weights.fillerHint")}
                      locked={locked}
                      onToggleLock={(id) =>
                        setLocked((prev) => {
                          const next = new Set(prev);
                          if (!next.delete(id)) next.add(id);
                          return next;
                        })
                      }
                      onRemove={(id) =>
                        togglePick(
                          form.picks.find((item) => low(item.asset) === id)!
                            .asset,
                        )
                      }
                    />
                  </div>
                </Section>
              </div>
            ) : null}
          </>
        ) : null}

        {stage === 2 ? (
          <Section>
            <div id="launch-size">
              {secTitle(3, "size")}
              <label
                htmlFor="launch-total"
                className="mt-3 block text-sm font-semibold"
              >
                {ui.t("launch.size.q")}
              </label>
              <div className="mt-2 flex items-center gap-3">
                <Input
                  id="launch-total"
                  inputMode="decimal"
                  autoComplete="off"
                  value={total}
                  onChange={(event: { target: { value: string } }) =>
                    applySize(event.target.value, poolPct)
                  }
                  className="h-14 max-w-[240px] text-2xl font-bold"
                />
                <span className="text-sm font-semibold text-[#D4D4D4]">
                  {ui.t("unit.usd")}
                </span>
              </div>
              <div className="mt-2">
                <ChipRow
                  label={ui.t("launch.size.q")}
                  value={total}
                  options={LAUNCH_SIZE_CHIPS}
                  onChange={(t) => applySize(t, poolPct)}
                  format={(t) => Number(t).toLocaleString("en-US")}
                />
              </div>
              <p className="mt-4 text-xs text-[#9BA19A]">
                {ui.t("launch.size.poolShare")}
              </p>
              <div className="mt-1.5">
                <ChipRow
                  label={ui.t("launch.size.poolShare")}
                  value={poolPct}
                  options={LAUNCH_POOL_CHIPS}
                  onChange={(p) => applySize(total, p)}
                  format={(p) => `${p}%`}
                />
              </div>
              <div
                data-fusion-bar=""
                data-fusion-bar-text=""
                className="mt-4 flex h-6 w-full overflow-hidden border border-white/15 font-mono text-[11px] leading-6"
              >
                <span
                  className="truncate bg-[var(--fusion-accent,#D0FF00)] px-2 text-[#070808]"
                  style={{ width: `${100 - poolPct}%` }}
                >
                  {ui.t("launch.size.basket", {
                    v: ui.f.usd(toNum(plan.budget)),
                  })}
                </span>
                <span
                  className="truncate bg-[#9C85FF] px-2 text-[#070808]"
                  style={{ width: `${poolPct}%` }}
                >
                  {ui.t("launch.size.pool", {
                    v: ui.f.usd(toNum(plan.liquidity)),
                  })}
                </span>
              </div>
              <p className="mt-2 text-sm leading-6">
                {ui.t("launch.size.result", {
                  tokens: ui.f.shares(toNum(plan.creatorShares)),
                  ticker: ticker || ui.t("create.shares"),
                  price: ui.f.price(plan.launchNav),
                })}{" "}
                {Math.abs(plan.premium) <= 0.001 ? (
                  <span className={ACCENT_TEXT}>
                    {ui.t("launch.size.matched")}
                  </span>
                ) : (
                  <span className="text-[#F0B90B]">
                    {ui.t("chip.premium", { value: ui.f.pct(plan.premium) })}
                  </span>
                )}
              </p>
              <p className="mt-1 text-xs leading-5 text-[#7C827C]">
                {ui.t("launch.size.slippageNote", {
                  max: ui.f.usd(toNum(plan.total)),
                  pct: `${form.slippage}%`,
                })}
              </p>
              <div className="mt-4 space-y-3 border-t border-white/[0.06] pt-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field
                    id="fusion-create-nav"
                    label={ui.t("create.nav")}
                    hint={ui.t("create.navHint")}
                    suffix={ui.t("unit.usd")}
                    value={form.nav}
                    onChange={(nav) =>
                      set({ nav, ...sizeFields(total, poolPct, nav) })
                    }
                  />
                  <Field
                    id="fusion-create-seed"
                    label={ui.t("create.seed")}
                    hint={ui.t("create.seedHint", {
                      max: ui.f.shares(toNum(snap.factory.maxSupply)),
                    })}
                    value={form.seed}
                    onChange={(seed) => set({ seed })}
                    inputMode="numeric"
                  />
                  <Field
                    id="fusion-create-pool-shares"
                    label={ui.t("create.poolShares")}
                    hint={ui.t("create.poolSharesHint")}
                    value={form.poolShares}
                    onChange={(poolShares) => set({ poolShares })}
                    inputMode="numeric"
                  />
                  <Field
                    id="fusion-create-pool-usd"
                    label={ui.t("create.poolUsd")}
                    hint={ui.t("create.poolUsdHint", {
                      min: ui.f.usd(toNum(snap.factory.minimumLiquidity)),
                    })}
                    suffix={ui.t("unit.usd")}
                    value={form.poolUsd}
                    onChange={(poolUsd) => set({ poolUsd })}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-[#9BA19A]">
                    {ui.t("trade.slippage")}
                  </span>
                  <ChipRow
                    label={ui.t("trade.slippage")}
                    value={form.slippage}
                    options={["0.5", "1", "2"]}
                    onChange={(slippage) => set({ slippage })}
                    format={(s) => `${s}%`}
                  />
                </div>
                <div>
                  <p className="text-xs font-semibold text-[#9BA19A]">
                    {ui.t("create.purchase")}
                  </p>
                  <ul className="mt-1 divide-y divide-white/[0.06]">
                    {plan.legs.map((leg) => (
                      <li
                        key={leg.asset}
                        className="flex items-center justify-between gap-3 py-1.5 text-sm"
                      >
                        <span className="min-w-0 break-words font-semibold">
                          {isUsd(snap, leg.asset)
                            ? ui.t("unit.usd")
                            : assetName(ui, snap.assets[low(leg.asset)])}
                        </span>
                        <span className="shrink-0 font-mono text-xs text-[#9BA19A]">
                          {ui.f.qty(toNum(leg.amount))} ·{" "}
                          {leg.usd === null ? "—" : ui.f.usd(toNum(leg.usd))}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <dl className="mt-1 text-sm">
                    <Row
                      label={ui.t("create.impact")}
                      value={ui.f.pct(Math.max(0, plan.impact), false)}
                      valueClass={
                        plan.impact > 0.02 ? "text-[#F0B90B]" : undefined
                      }
                    />
                  </dl>
                </div>
              </div>
            </div>
          </Section>
        ) : null}

        {stage === 2 ? (
          <Section>
            <div id="launch-fees">
              {secTitle(
                4,
                "fees",
                !preset ? (
                  <Chip tone="muted">{ui.t("launch.fees.custom")}</Chip>
                ) : undefined,
              )}
              <div className="mt-3 grid gap-2 sm:grid-cols-3">
                {(Object.keys(FEE_PRESETS) as FeePreset[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={preset === id}
                    onClick={() => set(FEE_PRESETS[id])}
                    className={cx(
                      "border border-white/15 p-3 text-left hover:border-white/30",
                      R_CTRL,
                    )}
                  >
                    <span className="block text-sm font-bold">
                      {ui.t(`launch.fees.preset.${id}`)}
                    </span>
                    <span className="mt-0.5 block text-xs leading-5 opacity-80">
                      {ui.t(`launch.fees.preset.${id}.desc`)}
                    </span>
                  </button>
                ))}
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center">
                <span className="text-xs text-[#9BA19A]">
                  {ui.t("create.buyTax")}
                </span>
                <ChipRow
                  label={ui.t("create.buyTax")}
                  value={
                    TAX_CHIPS.find(
                      (c) => pctToBps(c) === pctToBps(form.buyTax),
                    ) ?? null
                  }
                  options={TAX_CHIPS}
                  onChange={(buyTax) => set({ buyTax })}
                  format={(c) => `${c}%`}
                />
                <span className="text-xs text-[#9BA19A]">
                  {ui.t("create.sellTax")}
                </span>
                <ChipRow
                  label={ui.t("create.sellTax")}
                  value={
                    TAX_CHIPS.find(
                      (c) => pctToBps(c) === pctToBps(form.sellTax),
                    ) ?? null
                  }
                  options={TAX_CHIPS}
                  onChange={(sellTax) => set({ sellTax })}
                  format={(c) => `${c}%`}
                />
                <span className="text-xs text-[#9BA19A]">
                  {ui.t("launch.fees.for")}
                </span>
                <ChipRow
                  label={ui.t("create.taxDays")}
                  value={
                    TAX_DAY_CHIPS.find((c) => c === form.taxDays.trim()) ?? null
                  }
                  options={TAX_DAY_CHIPS}
                  onChange={(taxDays) => set({ taxDays })}
                  format={(d) => ui.t("launch.fees.days", { n: d })}
                />
              </div>
              <p className="mt-1 text-xs leading-5 text-[#7C827C]">
                {ui.t("create.taxHint")} · {ui.t("create.taxDaysHint")}
              </p>
              <p className="mt-4 text-sm font-semibold">
                {ui.t("create.splitTitle")}
              </p>
              <FillSplit
                ui={ui}
                rows={FEE_KEYS.map((key) => ({
                  id: key,
                  label: ui.t(`split.${key}`),
                  swatch: SPLIT_COLORS[key],
                }))}
                values={feeValues}
                onChange={(values) =>
                  set(
                    Object.fromEntries(
                      FEE_KEYS.map((key, i) => [key, bpsText(values[i])]),
                    ) as Partial<CreateForm>,
                  )
                }
                fillerLabel={ui.t("split.creator")}
                fillerHint={ui.t("launch.fees.creatorHint")}
              />
              <div className="mt-4 space-y-3 border-t border-white/[0.06] pt-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field
                    id="fusion-create-buy-tax"
                    label={ui.t("create.buyTax")}
                    suffix="%"
                    value={form.buyTax}
                    onChange={(buyTax) => set({ buyTax })}
                  />
                  <Field
                    id="fusion-create-sell-tax"
                    label={ui.t("create.sellTax")}
                    suffix="%"
                    value={form.sellTax}
                    onChange={(sellTax) => set({ sellTax })}
                  />
                  <Field
                    id="fusion-create-tax-days"
                    label={ui.t("create.taxDays")}
                    hint={ui.t("create.taxDaysHint")}
                    suffix={ui.t("unit.daysShort")}
                    value={form.taxDays}
                    onChange={(taxDays) => set({ taxDays })}
                    inputMode="numeric"
                  />
                  <Field
                    id="fusion-create-anti-farmer"
                    label={ui.t("create.antiFarmer")}
                    hint={ui.t("create.antiFarmerHint")}
                    suffix={ui.t("unit.minutesShort")}
                    value={form.antiFarmerMinutes}
                    onChange={(antiFarmerMinutes) => set({ antiFarmerMinutes })}
                    inputMode="numeric"
                  />
                  {pctToBps(form.dividends) > 0 ? (
                    <Field
                      id="fusion-create-min-hold"
                      label={ui.t("create.minHold")}
                      suffix="%"
                      value={form.minHold}
                      onChange={(minHold) => set({ minHold })}
                      hint={ui.t("create.minHoldHint", {
                        shares: ui.f.shares(toNum(plan.minHoldShares)),
                        value: ui.f.usd(
                          toNum(plan.minHoldShares) * plan.launchNav,
                        ),
                        pct: ui.f.pct(
                          plan.seedShares > 0n
                            ? toNum(plan.minHoldShares) / toNum(plan.seedShares)
                            : 0,
                          false,
                        ),
                      })}
                    />
                  ) : null}
                  {pctToBps(form.acc) + pctToBps(form.ret) > 0 ? (
                    <Field
                      id="fusion-create-min-strategy"
                      label={ui.t("create.minStrategy")}
                      hint={ui.t("create.minStrategyHint")}
                      suffix={ui.t("unit.usd")}
                      value={form.minStrategy}
                      onChange={(minStrategy) => set({ minStrategy })}
                    />
                  ) : null}
                </div>
                {pctToBps(form.dividends) > 0 ? (
                  <p className="text-xs leading-5 text-[#7C827C]">
                    {ui.t("create.rewardTokenNote")}
                  </p>
                ) : null}
              </div>
            </div>
          </Section>
        ) : null}

        {stage === 3 ? (
          <Section className="space-y-4">
            <div id="launch-summary" className="space-y-4">
              <div className="flex items-center gap-3">
                <FusionMark className="h-5 w-5 shrink-0 text-[var(--fusion-accent,#D0FF00)]" />
                {form.imagePreview ? (
                  <img
                    src={form.imagePreview}
                    alt=""
                    className="h-14 w-14 shrink-0 border border-white/15 object-cover"
                  />
                ) : (
                  <span className="grid h-14 w-14 shrink-0 place-items-center border-2 border-dashed border-white/20 text-[#7C827C]">
                    <ImagePlus aria-hidden="true" className="h-5 w-5" />
                  </span>
                )}
                <div className="min-w-0">
                  <p className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#7C827C]">
                    {ui.t("launch.sum.title")}
                  </p>
                  <p className="mt-1 break-words text-xl font-black leading-tight">
                    {form.name.trim() || ui.t("launch.unnamed")}{" "}
                    <span className="font-mono text-sm text-[#9BA19A]">
                      {form.symbol.trim() || "—"}
                    </span>
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => goSection("weights")}
                className="block w-full text-left"
              >
                <SplitBar
                  parts={[
                    ...form.picks.map((item, i) => ({
                      bps: pctToBps(item.weight),
                      className: SHADES[i % SHADES.length],
                    })),
                    {
                      bps: Math.max(
                        0,
                        10_000 - pickValues.reduce((s, v) => s + v, 0),
                      ),
                      className: "bg-white/10",
                    },
                  ]}
                />
                <span className="mt-1.5 block truncate text-xs text-[#9BA19A]">
                  {form.picks.length
                    ? form.picks
                        .slice(0, 4)
                        .map(
                          (item) =>
                            `${snap.assets[low(item.asset)]?.symbol ?? "?"} ${bpsText(pctToBps(item.weight))}`,
                        )
                        .join(" · ") +
                      (form.picks.length > 4
                        ? ` · +${form.picks.length - 4}`
                        : "")
                    : ui.t("launch.weights.empty")}
                </span>
              </button>
              <dl className="border-t border-white/[0.06] pt-2 text-sm">
                <Row
                  label={ui.t("launch.sum.youPay")}
                  value={ui.f.usd(toNum(plan.total))}
                  valueClass={ACCENT_TEXT}
                />
                <Row
                  label={ui.t("launch.sum.youGet")}
                  value={`${ui.f.shares(toNum(plan.creatorShares))} ${ticker}`}
                />
                <Row
                  label={ui.t("launch.sum.start")}
                  value={ui.f.price(plan.launchNav)}
                />
                <Row
                  label={ui.t("launch.sum.tax")}
                  value={ui.t("launch.sum.taxValue", {
                    buy: ui.f.bps(pctToBps(form.buyTax)),
                    sell: ui.f.bps(pctToBps(form.sellTax)),
                    days: form.taxDays,
                  })}
                />
              </dl>
              <button
                type="button"
                onClick={() => goSection("fees")}
                className="block w-full text-left"
              >
                <SplitBar
                  parts={[
                    ...FEE_KEYS.map((key, i) => ({
                      bps: feeValues[i],
                      className: SPLIT_COLORS[key],
                    })),
                    { bps: creatorBps, className: SPLIT_COLORS.creator },
                  ]}
                />
                <span className="mt-1.5 block text-xs text-[#9BA19A]">
                  {ui.t("create.reviewSplitValue", {
                    d: ui.f.bps(feeValues[0]),
                    lp: ui.f.bps(feeValues[1]),
                    a: ui.f.bps(feeValues[2]),
                    r: ui.f.bps(feeValues[3]),
                    c: ui.f.bps(creatorBps),
                  })}
                </span>
              </button>
              <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2 text-xs">
                <span className="text-[#9BA19A]">
                  {ui.t("launch.sum.address")}
                </span>
                {mining.state === "found" && mining.address ? (
                  <span className="font-mono">
                    {mining.address.slice(0, 6)}…
                    <span className={ACCENT_TEXT}>
                      {mining.address.slice(-4)}
                    </span>{" "}
                    <Check
                      aria-hidden="true"
                      className={cx("inline h-3.5 w-3.5", ACCENT_TEXT)}
                    />
                  </span>
                ) : null}
                {mining.state === "mining" ? (
                  <span className="font-mono text-[#9BA19A]">
                    {ui.t("create.mining", { n: ui.f.int(mining.tried) })}
                  </span>
                ) : null}
                {mining.state === "unavailable" || mining.state === "idle" ? (
                  <span className="flex items-center gap-2">
                    <span className="text-[#F0B90B]">
                      {ui.t(
                        mining.state === "unavailable"
                          ? "launch.sum.addressUnavailable"
                          : "launch.sum.addressIdle",
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={() => void startMining()}
                      className="font-semibold underline"
                    >
                      {ui.t("launch.sum.retry")}
                    </button>
                  </span>
                ) : null}
              </div>
              {plan.errors.length ? (
                <div className="space-y-1.5 border-t border-white/[0.06] pt-2">
                  <p className="text-xs font-semibold text-[#F0B90B]">
                    {ui.t("launch.sum.fix", { n: plan.errors.length })}
                  </p>
                  <ul className="space-y-1">
                    {errorsBySection.map((item) => (
                      <li key={item.code}>
                        <button
                          type="button"
                          onClick={() => goSection(item.section)}
                          className="flex w-full items-start gap-2 text-left text-xs leading-5 text-[#D4D4D4] hover:text-white"
                        >
                          <ChevronRight
                            aria-hidden="true"
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#F0B90B]"
                          />
                          {ui.t(item.code)}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p
                  className={cx(
                    "border-t border-white/[0.06] pt-2 text-xs font-semibold",
                    ACCENT_TEXT,
                  )}
                >
                  {ui.t("launch.sum.ready")}
                </p>
              )}
              {plan.warnings.length ? (
                <Issues ui={ui} codes={plan.warnings} tone="warning" />
              ) : null}
              {ready ? (
                <TxButton
                  data-fusion-mega=""
                  state={tx.state}
                  idleLabel={launchLabel}
                  className="h-auto min-h-[56px] w-full whitespace-normal py-2 text-base font-black"
                  disabled={launchDisabled}
                  onClick={launch}
                >
                  {txLabel(ui, tx.state, launchLabel)}
                </TxButton>
              ) : null}
            </div>
          </Section>
        ) : null}
      </div>

      <div
        data-fusion-split=""
        className="flex flex-wrap items-center gap-3 border-t border-white/[0.08] p-4"
      >
        <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 gap-y-3">
          <Button
            data-fusion-btn="secondary"
            variant="outline"
            onClick={() => (stage > 0 ? goStage(stage - 1) : onBack())}
            aria-label={ui.t("launch.backTo", {
              name: stage > 0 ? stepNames[stage - 1] : ui.t("launch.back"),
            })}
            className="min-h-[52px] px-4"
          >
            <ArrowLeft aria-hidden="true" className="h-4 w-4" />
            {ui.t("common.back")}
            <span className="hidden font-semibold normal-case tracking-normal text-[#9BA19A] sm:inline">
              · {stage > 0 ? stepNames[stage - 1] : ui.t("launch.back")}
            </span>
          </Button>
          {confirmReset ? null : (
            <button
              type="button"
              data-fusion-btn="quiet"
              data-fusion-tone="danger"
              onClick={() => setConfirmReset(true)}
              aria-label={ui.t("launch.startOver")}
              className={QUIET_BTN}
            >
              <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {ui.t("launch.startOver")}
              </span>
            </button>
          )}
          {draftState === "session" ? (
            <span
              role="status"
              className="w-full text-xs font-semibold text-[#F0B90B] sm:w-auto"
            >
              {ui.t("launch.draftSession")}
            </span>
          ) : null}
        </div>
        {confirmReset ? (
          <span
            role="group"
            aria-label={ui.t("launch.startOverConfirm")}
            className="order-last flex w-full flex-wrap items-center border border-[#F6465D]/40 bg-[#F6465D]/10 sm:order-none sm:w-auto"
          >
            <span className="px-2.5 text-[13px] font-semibold text-white">
              {ui.t("launch.startOverConfirm")}
            </span>
            <button
              type="button"
              data-fusion-btn="quiet"
              data-fusion-tone="danger"
              onClick={() => {
                setConfirmReset(false);
                startOver();
                goStage(0);
              }}
              className={cx(QUIET_BTN, "!text-[#FF9AA6]")}
            >
              {ui.t("launch.startOverYes")}
            </button>
            <button
              type="button"
              data-fusion-btn="quiet"
              onClick={() => setConfirmReset(false)}
              className={QUIET_BTN}
            >
              {ui.t("common.cancel")}
            </button>
          </span>
        ) : null}
        {stage < LAUNCH_STEPS.length - 1 ? (
          <button
            type="button"
            data-fusion-mega=""
            aria-label={ui.t("launch.nextStep", { name: stepNames[stage + 1] })}
            onClick={() => goStage(stage + 1)}
            className="flex min-h-[52px] items-center gap-3 border-[3px] border-[#070808] bg-[var(--fusion-accent,#D0FF00)] px-5 text-base font-black uppercase tracking-tight text-[#070808] sm:text-lg"
          >
            <span className="sm:hidden">{ui.t("common.next")}</span>
            <span className="hidden sm:inline">
              {ui.t("launch.nextStep", { name: stepNames[stage + 1] })}
            </span>
            <ChevronRight aria-hidden="true" className="h-5 w-5" />
          </button>
        ) : null}
        {stage === LAUNCH_STEPS.length - 1 && !ready ? (
          <button
            type="button"
            data-fusion-mega=""
            aria-label={launchLabel}
            onClick={launch}
            className="flex min-h-[52px] items-center gap-3 border-[3px] border-[#070808] bg-[var(--fusion-accent,#D0FF00)] px-5 text-base font-black uppercase tracking-tight text-[#070808] sm:text-lg"
          >
            <Wallet aria-hidden="true" className="h-5 w-5" />
            {launchLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function useNow() {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(nowSeconds());
    const timer = setInterval(() => setNow(nowSeconds()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

interface NavItem {
  key: string;
  label: string;
  short?: string;
  icon: typeof Rocket;
  onClick?: () => void;
  href?: string;
  current?: boolean;
  dot?: boolean;
  expanded?: boolean;
}

export function FusionView({runtime}: {runtime: FusionRuntime}) {
  const {wallet,i18n,notify,backend} = runtime;
  const zh = (i18n.locale || "").toLowerCase().startsWith("zh");
  const t = (key: string, params?: Params) => i18n.t(key, undefined, params);
  const [tab, setTab] = useState<Tab>("discover");
  const [detail, setDetail] = useState<Address | null>(null);
  const tick = useNow();
  const account = wallet.isConnected && !wallet.isWrongNetwork ? wallet.address : undefined;
  const {snap,loadError,refresh} = useFusionSnapshot(backend,account);
  const [retrying,setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    // Keep the icon turning long enough to read as feedback, even when the load fails instantly.
    await Promise.all([
      refresh(),
      new Promise((resolve) => setTimeout(resolve, 600)),
    ]);
    setRetrying(false);
  };
  const retryButton = (
    <Button
      data-fusion-btn="secondary"
      variant="outline"
      disabled={retrying}
      aria-busy={retrying}
      onClick={() => void retry()}
      className="w-full sm:w-auto"
    >
      <RefreshCw
        aria-hidden="true"
        className={cx("h-4 w-4", retrying && "animate-spin")}
      />
      {t("load.retry")}
    </Button>
  );
  // Chinese convention: red is up. Elsewhere green is up.
  const redUp = zh;
  const ui: Ui = {
    t,
    zh,
    f: createFormat(zh, t),
    upText: redUp ? "text-[#F6465D]" : "text-[#2EBD85]",
    downText: redUp ? "text-[#2EBD85]" : "text-[#F6465D]",
    buyClass: redUp ? SOLID_RED : SOLID_GREEN,
    sellClass: redUp ? SOLID_GREEN : SOLID_RED,
    buyFill: redUp ? FILL_RED : FILL_GREEN,
    sellFill: redUp ? FILL_GREEN : FILL_RED,
  };
  const walletView: WalletView = {
    address: wallet.address,
    isConnected: wallet.isConnected,
    isWrongNetwork: wallet.isWrongNetwork,
  };
  const connect = () => {
    try {
      wallet.connect();
    } catch {
      notify.warning(t("wallet.connectUnavailable"));
    }
  };
  const switchNetwork = async () => {
    try {
      await wallet.switchChain();
    } catch {
      notify.warning(t("wallet.switchUnavailable"));
    }
  };
  const goTab = (next: Tab) => {
    setTab(next);
    setDetail(null);
  };
  const [design, setDesign] = useDesign();
  const ctx: Ctx | null = snap
    ? {
        ui,
        snap,
        backend,
        wallet: walletView,
        notify,
        now: tick ?? snap.now,
        refresh,
        connect,
        switchNetwork: () => void switchNetwork(),
        open: (token) => setDetail(token),
        navStyle: design.navStyle,
      }
    : null;
  const [showTop, setShowTop] = useState(false);
  const showScope = (scope: "favorites" | "holdings") => {
    setDetail(null);
    setTab("discover");
    setTimeout(
      () =>
        window.dispatchEvent(new CustomEvent("fusion:scope", { detail: scope })),
      0,
    );
  };
  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > 600);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  // Demo-host hook: the style-exploration frames switch the built-in skin off to compare older directions.
  const skinOn = !(
    typeof window !== "undefined" &&
    (window as unknown as { __fusionSkin?: string }).__fusionSkin === "off"
  );
  const detailIndex =
    ctx && detail
      ? (ctx.snap.indexes.find((item) => same(item.token, detail)) ?? null)
      : null;

  const [moreOpen, setMoreOpen] = useState(false);
  // Discover stays a section of the home page: the nav link returns there and scrolls to it.
  // Scrolling uses CSS scroll-behavior (smooth, or instant under reduced motion) from BASE_CSS.
  const marketsRef = useRef<HTMLElement | null>(null);
  const goMarkets = () => {
    goTab("discover");
    setTimeout(() => marketsRef.current?.scrollIntoView({ block: "start" }), 0);
  };
  const sheetOpen = !!detailIndex && design.navStyle === "sheet";
  const onRootKeyDown = (event: { key: string }) => {
    if (event.key !== "Escape") return;
    if (moreOpen) setMoreOpen(false);
    else if (sheetOpen) setDetail(null);
  };
  const onHome = tab === "discover" && !detailIndex;
  const navItems: NavItem[] = [
    ...(design.navStyle === "home"
      ? [
          {
            key: "home",
            label: t("app.name"),
            icon: Compass,
            onClick: () => goTab("discover"),
          },
        ]
      : []),
    {
      key: "markets",
      label: t("nav.markets"),
      icon: Layers,
      onClick: goMarkets,
      current: onHome,
    },
    {
      key: "launch",
      label: t("hero.launch"),
      short: t("nav.launch"),
      icon: Rocket,
      onClick: () => goTab("launch"),
      current: tab === "launch" && !detailIndex,
    },
    {
      key: "favs",
      label: t("discover.scope.favorites"),
      icon: Star,
      onClick: () => showScope("favorites"),
    },
    {
      key: "wallet",
      label:
        walletView.isConnected && walletView.address
          ? shortAddress(walletView.address)
          : t("wallet.connect"),
      short:
        walletView.isConnected && walletView.address
          ? shortAddress(walletView.address)
          : t("nav.wallet"),
      icon: Wallet,
      onClick: () =>
        walletView.isConnected ? showScope("holdings") : connect(),
      dot: walletView.isConnected,
    },
  ];
  const linkItems: NavItem[] = [
    { key: "x", label: t("side.x"), icon: Twitter, href: FUSION_X_URL },
    { key: "tg", label: t("side.tg"), icon: Send, href: FUSION_TG_URL },
  ];
  const topItem: NavItem = {
    key: "top",
    label: t("common.top"),
    icon: ArrowUp,
    onClick: () => window.scrollTo({ top: 0 }),
  };

  return (
    <div
      data-fusion-root=""
      onKeyDown={onRootKeyDown}
      data-skin={skinOn ? "fusion" : undefined}
      data-fusion-tex={design.texture === "none" ? undefined : design.texture}
      data-fusion-glow={design.glow === "none" ? undefined : design.glow}
      data-fusion-after={
        design.glow !== "none" || design.grainOverlay ? "" : undefined
      }
      data-fusion-band={design.hazardBand ? "on" : undefined}
      data-fusion-launch={design.hazardLaunch ? "on" : undefined}
      data-fusion-tag={design.hazardTag ? "on" : undefined}
      data-fusion-head={design.headings}
      data-fusion-hover={design.rowHover}
      data-fusion-progress={design.progressStyle}
      data-fusion-index={design.indexStyle}
      style={skinOn ? designVars(design) : undefined}
      className="min-h-screen w-full bg-[#050606] text-white"
    >
      <style>{BASE_CSS + "\n" + BUTTON_CSS + "\n" + FUSION_MOTION_CSS}</style>
      {skinOn ? <style>{FUSION_CSS + "\n" + SWATCH_CSS}</style> : null}
      {skinOn ? <div data-hz-band="" aria-hidden="true" /> : null}
      {ctx && design.ticker ? <TickerTape ctx={ctx} /> : null}
      <div className="mx-auto w-full max-w-[1200px] space-y-4 px-3 pb-28 pt-4 sm:px-5 lg:pb-6 lg:pr-20 min-[1360px]:pr-5">
        {loadError && ctx ? (
          <StateNotice
            tone="warning"
            title={t("load.stale")}
            body={t("load.staleBody")}
            action={retryButton}
          />
        ) : null}
        {loadError && !ctx ? (
          <StateNotice
            tone="danger"
            live="assertive"
            title={t("load.error")}
            body={t("load.errorBody")}
            action={retryButton}
          />
        ) : ctx &&
          tab === "discover" &&
          !(ctx && detailIndex && design.navStyle !== "sheet") ? (
          // One stable tree for loading and loaded states: the hero (the largest paint) never remounts.
          <div className="space-y-4 lg:space-y-6">
            <div
              className={cx(R_PANEL, "border border-white/[0.08] bg-[#0A0C0B]")}
            >
              <Hero ui={ui} onLaunch={() => goTab("launch")} />
              {ctx ? (
                <DiscoverStats ctx={ctx} />
              ) : (
                <section
                  data-fusion-split=""
                  aria-hidden="true"
                  className="border-t border-white/[0.08] p-4 sm:p-5"
                >
                  <span className="block h-3 w-40 animate-pulse bg-white/10" />
                  <span className="mt-3 block h-10 w-56 animate-pulse bg-white/10" />
                </section>
              )}
            </div>
            {ctx ? (
              <DiscoverView
                ctx={ctx}
                onLaunch={() => goTab("launch")}
                sectionRef={marketsRef}
              />
            ) : (
              <div
                role="status"
                aria-live="polite"
                aria-busy="true"
                className={cx(
                  R_PANEL,
                  "space-y-3 border border-white/[0.08] bg-[#0A0C0B] p-4",
                )}
              >
                <span className="sr-only">{t("load.loading")}</span>
                {[0, 1, 2].map((row) => (
                  <span
                    key={row}
                    aria-hidden="true"
                    className="flex items-center gap-3"
                  >
                    <span className="h-10 w-10 shrink-0 animate-pulse bg-white/10" />
                    <span className="flex-1 space-y-2">
                      <span className="block h-3 w-32 animate-pulse bg-white/10" />
                      <span className="block h-3 w-48 animate-pulse bg-white/[0.06]" />
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : !ctx ? (
          <div
            role="status"
            aria-live="polite"
            aria-busy="true"
            className="grid min-h-[70vh] place-items-center"
          >
            <div className="flex w-full max-w-[320px] flex-col items-center gap-5 text-center">
              <FusionLoader className="h-36 w-36" />
              <span className="text-3xl font-black uppercase tracking-tight">
                {t("app.name")}
              </span>
              <span className="font-mono text-xs uppercase tracking-wider text-[#9BA19A]">
                {t("load.loading")}
              </span>
            </div>
          </div>
        ) : detailIndex && design.navStyle !== "sheet" ? (
          <DetailView
            ctx={ctx}
            index={detailIndex}
            onBack={() => setDetail(null)}
          />
        ) : (
          <CreateView ctx={ctx} onBack={() => goTab("discover")} />
        )}
      </div>
      <nav
        aria-label={t("side.label")}
        className="fixed right-3 top-1/2 z-50 hidden -translate-y-1/2 flex-col items-center gap-2 lg:flex"
      >
        <style>
          {
            "@keyframes h-side-in{from{opacity:0;transform:scale(.6)}to{opacity:1;transform:none}}"
          }
        </style>
        {[...navItems, ...linkItems, ...(showTop ? [topItem] : [])].map(
          (item) => {
            const cls = cx(
              "relative grid h-12 w-12 place-items-center border-2 border-[#070808] bg-[var(--fusion-accent,#D0FF00)] text-[#070808]",
              R_CTRL,
            );
            const inner = (
              <>
                <item.icon aria-hidden="true" className="h-5 w-5" />
                {item.dot ? (
                  <span
                    aria-hidden="true"
                    className="absolute right-1 top-1 h-2 w-2 rounded-full border border-[#070808] bg-[#3DD68C]"
                  />
                ) : null}
              </>
            );
            return item.href ? (
              <a
                key={item.key}
                data-fusion-side=""
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={item.label}
                title={item.label}
                className={cls}
              >
                {inner}
              </a>
            ) : (
              <button
                key={item.key}
                type="button"
                data-fusion-side=""
                style={
                  item.key === "top"
                    ? {
                        animation:
                          "h-side-in .2s cubic-bezier(.2,.8,.2,1) both",
                      }
                    : undefined
                }
                aria-label={item.label}
                title={item.label}
                aria-current={item.current ? "page" : undefined}
                onClick={item.onClick}
                className={cls}
              >
                {inner}
              </button>
            );
          },
        )}
      </nav>
      {/* Phones and tablets: a labelled bottom bar replaces the rail so it never covers content. */}
      <nav
        aria-label={t("nav.label")}
        data-fusion-bottom=""
        className="fixed inset-x-0 bottom-0 z-50 border-t-2 border-white/80 bg-[#0A0C0B] pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {moreOpen ? (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={() => setMoreOpen(false)}
            className="fixed inset-0 -z-10 cursor-default bg-black/40"
          />
        ) : null}
        {moreOpen ? (
          <div
            id="h-more-menu"
            className="absolute bottom-full right-2 mb-2 flex w-56 flex-col border-2 border-white/80 bg-[#0A0C0B] p-1 shadow-[4px_4px_0_var(--fusion-accent,#D0FF00)]"
          >
            {linkItems.map((item) => (
              <a
                key={item.key}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setMoreOpen(false)}
                className="flex min-h-[44px] items-center gap-3 px-3 text-sm font-semibold hover:bg-white/[0.06]"
              >
                <item.icon aria-hidden="true" className="h-4 w-4" />
                {item.label}
              </a>
            ))}
          </div>
        ) : null}
        <ul className="mx-auto grid max-w-[640px] grid-cols-5">
          {[
            ...navItems.filter((item) => item.key !== "home"),
            {
              key: "more",
              label: t("nav.more"),
              icon: Menu,
              onClick: () => setMoreOpen((open) => !open),
              expanded: moreOpen,
            } as NavItem,
          ].map((item) => (
            <li key={item.key}>
              <button
                type="button"
                aria-current={item.current ? "page" : undefined}
                aria-expanded={item.key === "more" ? moreOpen : undefined}
                aria-controls={item.key === "more" ? "h-more-menu" : undefined}
                onClick={() => {
                  if (item.key !== "more") setMoreOpen(false);
                  item.onClick?.();
                }}
                data-fusion-tab=""
                className={cx(
                  "relative flex h-[60px] w-full flex-col items-center justify-center gap-1 px-1 text-[11px] font-semibold leading-none",
                  item.current || item.expanded
                    ? ACCENT_TEXT
                    : "text-[#9BA19A] hover:text-white",
                )}
              >
                {item.current ? (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-3 top-0 h-[3px] bg-[var(--fusion-accent,#D0FF00)]"
                  />
                ) : null}
                <span className="relative">
                  <item.icon aria-hidden="true" className="h-5 w-5" />
                  {item.dot ? (
                    <span
                      aria-hidden="true"
                      className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-[#3DD68C]"
                    />
                  ) : null}
                </span>
                <span className="max-w-full truncate">
                  {item.short ?? item.label}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      {showTop ? (
        <button
          type="button"
          data-fusion-top=""
          aria-label={topItem.label}
          title={topItem.label}
          onClick={topItem.onClick}
          className={cx(
            "fixed bottom-[76px] right-3 z-40 grid h-11 w-11 place-items-center lg:hidden",
            R_CTRL,
          )}
        >
          <ArrowUp aria-hidden="true" className="h-5 w-5" />
        </button>
      ) : null}
      {ctx && detailIndex && design.navStyle === "sheet" ? (
        <div
          className="fixed inset-0 z-[55] flex justify-end bg-black/60"
          onClick={() => setDetail(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={detailIndex.symbol}
            onClick={(event: { stopPropagation: () => void }) =>
              event.stopPropagation()
            }
            className="h-full w-full max-w-[920px] overflow-y-auto border-l-2 border-white/80 bg-[#050606] p-3 sm:p-5"
            style={{
              animation: "h-sheet-in .28s cubic-bezier(.2,.8,.2,1) both",
            }}
          >
            <style>
              {
                "@keyframes h-sheet-in{from{transform:translateX(40px);opacity:0}to{transform:none;opacity:1}}"
              }
            </style>
            <div className="sticky top-0 z-10 -mx-3 mb-3 flex items-center justify-between border-b border-white/10 bg-[#050606] px-3 py-2 sm:-mx-5 sm:px-5">
              <span className="font-mono text-xs font-bold uppercase tracking-wider text-[#9BA19A]">
                {detailIndex.symbol}
              </span>
              <button
                type="button"
                autoFocus
                onClick={() => setDetail(null)}
                aria-label={t("common.close")}
                className="grid h-10 w-10 place-items-center border-2 border-white/80 text-white"
              >
                <X aria-hidden="true" className="h-5 w-5" />
              </button>
            </div>
            <DetailView
              ctx={ctx}
              index={detailIndex}
              onBack={() => setDetail(null)}
            />
          </div>
        </div>
      ) : null}
      {skinOn && SHOW_DESIGN_PANEL ? (
        <DesignPanel value={design} onChange={setDesign} />
      ) : null}
    </div>
  );
}
