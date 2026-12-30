import { execFile } from "node:child_process";
import { cp, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { err, ok, type Result } from "../../packages/catalog-contracts/src/result.js";
import { previewFiles } from "./preview-artifact.mjs";
import { smokePreviewStatic } from "./preview-browser.mjs";
import { previewContext, validatePreviewManifest, type PreviewError } from "./preview-policy.mjs";

async function compileStyles(frontend: string, output: string): Promise<Result<void, PreviewError>> {
  return new Promise(resolveResult => {
    execFile(process.execPath, [join(frontend, "node_modules/tailwindcss/lib/cli.js"), "--input", "app/globals.css",
      "--config", "tailwind.config.ts", "--output", output, "--minify"],
    { cwd: frontend, timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: "1", NODE_ENV: "production", ENV: "PREVIEW" } },
    error => resolveResult(error ? err({ code: "PREVIEW_STYLES_BUILD_FAILED" }) : ok(undefined)));
  });
}

async function main(): Promise<Result<void, PreviewError>> {
  const checkOnly = process.argv[4] === "--check-only";
  if (process.env.ENV !== "PREVIEW" || process.argv.length !== (checkOnly ? 5 : 4))
    return err({ code: "PREVIEW_BUILD_ARGUMENTS_INVALID" });
  // This job deliberately has no backend, archive, AWS or Vercel credential.
  for (const name of ["VERCEL_TOKEN", "BASE_FORK_UPSTREAM_RPC_URL", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "BACKEND_SERVICE_TOKEN"])
    if (process.env[name]) return err({ code: "PREVIEW_BUILD_DEPLOYMENT_CREDENTIAL_PRESENT" });
  const artifactArg = process.argv[2], evidenceArg = process.argv[3];
  if (!artifactArg || !evidenceArg || !process.env.RUNNER_TEMP) return err({ code: "PREVIEW_BUILD_ARGUMENTS_INVALID" });
  const artifact = resolve(artifactArg), evidence = resolve(evidenceArg), temporary = resolve(process.env.RUNNER_TEMP);
  if (!artifact.startsWith(`${temporary}/`) || !evidence.startsWith(`${temporary}/`) || artifact === evidence)
    return err({ code: "PREVIEW_BUILD_OUTPUT_MUST_USE_RUNNER_TEMP" });
  const frontend = resolve("frontend");
  const entry = join(frontend, "src/fusion/preview/entry.tsx");
  const html = join(frontend, "src/fusion/preview/index.html");
  try {
    if (!(await lstat(entry)).isFile() || !(await lstat(html)).isFile()) return err({ code: "PREVIEW_UI_ENTRY_NOT_INTEGRATED" });
  } catch { return err({ code: "PREVIEW_UI_ENTRY_NOT_INTEGRATED" }); }
  const staticDirectory = join(artifact, "static");
  await mkdir(artifact, { recursive: false });
  await cp(join(frontend, "public"), staticDirectory, { recursive: true, dereference: false, errorOnExist: true, force: false });
  const shell = await readFile(html, "utf8");
  if (!shell.includes('/preview.js') || !shell.includes('/preview.css')) return err({ code: "PREVIEW_UI_ASSET_REFERENCES_MISSING" });
  await writeFile(join(staticDirectory, "index.html"), shell, { flag: "wx" });
  try {
    await build({ absWorkingDir: frontend, entryPoints: [entry], outfile: join(staticDirectory, "preview.js"),
      tsconfig: join(frontend, "tsconfig.json"), bundle: true, platform: "browser", format: "iife",
      target: "es2022", jsx: "automatic", minify: true, sourcemap: false, legalComments: "eof", logLevel: "silent",
      // Static previews do not have Next's public-environment replacement. Keep
      // these browser constants explicit; never copy the runner environment.
      define: { "process.env.NODE_ENV": '"production"', "process.env.ENV": '"PREVIEW"',
        "process.env.NEXT_PUBLIC_FUSION_ENV": '"PREVIEW"',
        "process.env.NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN": '""' } });
  } catch { return err({ code: "PREVIEW_BROWSER_BUNDLE_FAILED" }); }
  const styles = await compileStyles(frontend, join(staticDirectory, "preview.css"));
  if (styles.kind === "error") return styles;
  const files = await previewFiles(staticDirectory);
  if (files.kind === "error") return files;
  const browser = await smokePreviewStatic(staticDirectory, evidence);
  if (browser.kind === "error") return browser;
  // A validation run can test the exact same bundle on forks and master. Only
  // the trusted PR publication path can produce a deployable manifest.
  if (checkOnly) return ok(undefined);
  if (!process.env.GITHUB_EVENT_PATH) return err({ code: "PREVIEW_BUILD_ARGUMENTS_INVALID" });
  const event: unknown = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const context = previewContext(process.env, event);
  if (context.kind === "error") return context;
  const manifest = validatePreviewManifest({ ...context.value, version: 1, environment: "PREVIEW", fixtureVersion: "fusion-preview-1",
    files: files.value, browser: { desktop: "passed", mobile: "passed", applicationRequests: 0, walletRequests: 0 } }, context.value);
  if (manifest.kind === "error") return manifest;
  await writeFile(join(artifact, "preview-manifest.json"), JSON.stringify(manifest.value) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ check: "preview-artifact", sourceSha: context.value.sourceSha, headSha: context.value.headSha,
    pullRequest: context.value.pullRequest, files: files.value.length, status: "passed", applicationServices: "none", publicFonts: "Google Fonts" }));
  return ok(undefined);
}

void main().then(result => {
  if (result.kind === "error") { console.error(JSON.stringify({ check: "preview-build", ...result.error })); process.exitCode = 1; }
}).catch(() => { console.error(JSON.stringify({ check: "preview-build", code: "PREVIEW_BUILD_UNEXPECTED_FAILURE" })); process.exitCode = 1; });
