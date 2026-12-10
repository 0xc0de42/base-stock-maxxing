import { browserPage } from "../helpers/browser-runtime.cts";
import { arrayValue } from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { frontend, frontendRequire } from "../helpers/paths.cts";
const React = frontendRequire("react");
const { renderToString } = frontendRequire("react-dom/server");
import { chromium, firefox } from "@playwright/test";

const source = path.resolve(
  process.env.LOADER_SOURCE ?? path.join(frontend, "src/fusion/Brand.tsx"),
);
const serverBundle = await build({
  entryPoints: [source],
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  external: ["react", "react/jsx-runtime"],
  write: false,
});
const module = {
  exports: {} as typeof import("../../frontend/src/fusion/Brand.tsx"),
};
vm.runInNewContext(serverBundle.outputFiles[0].text, {
  module,
  exports: module.exports,
  require: frontendRequire,
});
const { FusionLoader, FUSION_MOTION_CSS } = module.exports;
const markup = renderToString(
  React.createElement(
    React.Fragment,
    null,
    React.createElement("style", null, FUSION_MOTION_CSS),
    React.createElement(FusionLoader, { className: "test-loader" }),
  ),
);
const clientBundle = await build({
  stdin: {
    contents: `
import React,{useEffect} from 'react';
import {hydrateRoot} from 'react-dom/client';
import {FusionLoader,FUSION_MOTION_CSS} from ${JSON.stringify(source)};
function App(){useEffect(()=>{window.hydrated=true},[]);return <><style>{FUSION_MOTION_CSS}</style><FusionLoader className="test-loader"/></>}
hydrateRoot(document.getElementById('root'),<App/>);
`,
    resolveDir: frontend,
    loader: "tsx",
  },
  nodePaths: [path.join(frontend, "node_modules")],
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  write: false,
  define: { "process.env.NODE_ENV": '"development"' },
});
const server = http.createServer((req, res) => {
  res.setHeader(
    "Content-Type",
    req.url === "/hydrate.js" ? "text/javascript" : "text/html",
  );
  res.end(
    req.url === "/hydrate.js"
      ? clientBundle.outputFiles[0].text
      : `<!doctype html><html><body><div id="root">${markup}</div><script src="/hydrate.js"></script></body></html>`,
  );
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const listening = server.address();
assert(listening && typeof listening !== "string");
try {
  for (const engine of process.env.HYDRATION_BROWSER === "firefox"
    ? [firefox]
    : process.env.HYDRATION_BROWSER === "chromium"
      ? [chromium]
      : [chromium, firefox]) {
    const browser = await engine.launch({
      headless: true,
      ...(engine === chromium && process.env.CHROMIUM_EXECUTABLE
        ? { executablePath: process.env.CHROMIUM_EXECUTABLE }
        : {}),
    });
    try {
      const page = await browserPage(browser.newPage());
      const errors: unknown = [];
      page.on("pageerror", (error) => arrayValue(errors).push(error.message));
      page.on("console", (message) => {
        if (
          message.type() === "error" ||
          (message.type() === "warning" &&
            /hydrat|didn.t match/i.test(message.text()))
        )
          arrayValue(errors).push(message.text());
      });
      await page.goto(`http://127.0.0.1:${listening.port}`);
      await page.waitForFunction(() => window.hydrated === true);
      assert.deepEqual(errors, [], `${engine.name()}: hydration must not warn`);
      assert.equal(await page.locator(".fusion-3d-edge").count(), 12);
      const shape = await page
        .locator(".fusion-3d-ribbon--upper .fusion-3d-edge--1")
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            width: parseFloat(style.width),
            transform: style.transform,
            color: style.backgroundColor,
          };
        });
      assert(Math.abs(shape.width - Math.hypot(18, 18) * 2) < 0.02);
      assert.notEqual(shape.transform, "none");
      assert.equal(shape.color, "rgb(170, 207, 10)");
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(
        await page
          .locator(".fusion-3d-stage")
          .evaluate((el) => getComputedStyle(el).animationName),
        "none",
      );
      console.log(
        `PASS: ${engine.name()} loader hydration, geometry and reduced motion`,
      );
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
}
