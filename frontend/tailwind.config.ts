import type { Config } from "tailwindcss";

/** In code, `!visible` is a negation. Tailwind would read it as a class and emit `visibility: visible !important`.
 * Without the `!`, no important utility can be generated. */
const readClasses = (source: string) => source.replace(/!(?=[a-z])/gi, " ");

export default {
  content: {
    files: ["./app/**/*.{ts,tsx}", "./src/**/*.{ts,tsx}"],
    transform: { ts: readClasses, tsx: readClasses },
  },
  theme: {
    extend: {
      // Named colors, so a component says what a color means. The Fusion skin (src/fusion/design/skinCss.ts) selects
      // several of these class names to apply the active palette: rename them in both places.
      colors: {
        accent: "color-mix(in srgb, var(--fusion-accent, #D0FF00) calc(<alpha-value> * 100%), transparent)",
        "on-accent": "var(--fusion-on-accent, #070808)",
        ink: "#070808",
        page: "#050606",
        panel: "#0A0C0B",
        soft: "#D4D4D4",
        muted: "#9BA19A",
        dim: "#7C827C",
        up: { DEFAULT: "#3DD68C", strong: "#28A877" },
        down: { DEFAULT: "#FF5C70", strong: "#C42839" },
        danger: "#FF9AA6",
        warning: "#FFC53D",
        // Series colors: basket weights and fee shares.
        violet: "#A792FF",
        indigo: "#6A45FF",
        orange: "#FF7444",
        sand: "#CDD1BF",
      },
      fontSize: { micro: "11px" },
    },
  },
  plugins: [],
} satisfies Config;
