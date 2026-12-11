import type { DesignConfig } from "./config";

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

export const DESIGN_KNOBS: Array<{ group: string; items: DesignKnob[] }> = [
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
