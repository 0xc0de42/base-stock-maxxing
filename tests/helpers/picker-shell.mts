import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { build } from "esbuild";
import { frontend, frontendRequire } from "./paths.cts";

/** A self-contained application shell for the desktop and mobile picker. The
 * wallet stays disconnected, and every request is intercepted by Playwright. */
export async function pickerShell(factory: string) {
  const script = await build({
    stdin: {
      resolveDir: frontend,
      loader: "tsx",
      contents: `
      import { createRoot } from "react-dom/client";
      import { FusionView } from "./src/fusion/FusionView";
      import messages from "./src/fusion/i18n.json";
      const factory = ${JSON.stringify(factory)};
      const backend = {
        async loadShell() {
          return { kind: "ok", value: { now: Math.floor(Date.now()/1000), indexes: [],
            live: { factory, chainId: 8453, block: { number: 25 }, warnings: [], markets: [] } } };
        },
      };
      const wallet = { isConnected: false, isWrongNetwork: false, async connect() {}, async switchChain() {} };
      const indexClient = {
        manifest: { chainId: 8453, executionVersion: 2, contracts: { factory } },
        async validate() {}, async unchanged() {},
        route: async () => ({ route: { kind: "aerodrome" }, ratio: { numerator: 1n, denominator: 1n } }),
        block: async () => ({ number: 25, timestamp: Math.floor(Date.now()/1000) }),
      };
      const i18n = { locale: "en", t: (key, _, params) => Object.entries(params ?? {})
        .reduce((text, [name, value]) => text.replaceAll("{" + name + "}", String(value)), messages.en[key] ?? key) };
      createRoot(document.querySelector("main")).render(<FusionView runtime={{ backend, wallet, indexClient, i18n, notify: {} }} />);
    `,
    },
    tsconfig: path.join(frontend, "tsconfig.json"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    write: false,
    define: { "process.env.NODE_ENV": '"development"' },
  });
  const postcss = frontendRequire("postcss"),
    tailwind = frontendRequire("tailwindcss");
  const styles = path.join(frontend, "app/globals.css");
  const { css } = await postcss([tailwind({ content: [path.join(frontend, "src/**/*.{ts,tsx}")] })]).process(
    await readFile(styles, "utf8"),
    { from: styles },
  );
  const origin = "https://picker.test";
  return {
    origin,
    async setup(page: Page) {
      await page.route("**/*", (route) => route.abort());
      await page.route(origin + "/", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><style>${css}</style><main></main><script src="/app.js"></script>`,
        }),
      );
      await page.route(origin + "/app.js", (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: script.outputFiles[0].text,
        }),
      );
      await page.route(/^https:\/\/picker\.test\/(?:cstocks\/[a-f0-9]{64}\.png|fonts\/[\w.-]+\.woff2)$/, (route) =>
        route.fulfill({
          path: path.join(frontend, "public", new URL(route.request().url()).pathname),
        }),
      );
    },
  };
}
