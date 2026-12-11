export interface DesignConfig {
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

export const DESIGN_DEFAULTS: DesignConfig = {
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

export const DESIGN_BASES: Record<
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

export const DESIGN_SECONDARIES: Record<DesignConfig["secondary"], string> = {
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

export const DESIGN_ACCENTS: Record<DesignConfig["accent"], string> = {
  lime: "#C8F43C",
  launch: "#C5F82A",
  pink: "#FF3DA8",
  cyan: "#22E4FF",
  orange: "#FF7A1A",
};
