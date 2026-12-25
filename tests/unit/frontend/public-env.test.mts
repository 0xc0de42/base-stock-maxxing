import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

type PublicEnv = typeof import("../../../frontend/src/config/publicEnv.ts");

/** Loads the module as a page does: the build has put in the given settings, and there is no `process`. */
function inPage(settings: Record<string, string>): PublicEnv {
  const built = buildSync({
    entryPoints: [new URL("../../../frontend/src/config/publicEnv.ts", import.meta.url).pathname],
    bundle: true,
    write: false,
    platform: "browser",
    format: "cjs",
    define: Object.fromEntries(
      Object.entries(settings).map(([name, value]) => [`process.env.${name}`, JSON.stringify(value)]),
    ),
  });
  const module = { exports: {} as PublicEnv };
  runInNewContext(built.outputFiles[0]!.text, { module, exports: module.exports });
  return module.exports;
}

test("only the value false turns the unified asset data off", () => {
  const enabled = (value: string) => inPage({ NEXT_PUBLIC_UNIFIED_ASSET_DATA: value }).unifiedAssetDataEnabled();
  assert.equal(enabled("false"), false);
  for (const value of ["true", "", "0", "FALSE"]) assert.equal(enabled(value), true, value);
});

test("a page without a process never counts as the development server", () => {
  assert.equal(inPage({ NODE_ENV: "development", NEXT_PUBLIC_FUSION_ENV: "" }).isDevelopmentBuild(), false);
});

test("a development server shows developer tools unless its deployment is production", async (t) => {
  const { isDevelopmentBuild }: PublicEnv = await import("../../../frontend/src/config/publicEnv.ts");
  const names = ["NODE_ENV", "NEXT_PUBLIC_FUSION_ENV"];
  const before = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, { NODE_ENV: "development" });
  delete process.env.NEXT_PUBLIC_FUSION_ENV;
  assert.equal(isDevelopmentBuild(), true);
  process.env.NEXT_PUBLIC_FUSION_ENV = "production";
  assert.equal(isDevelopmentBuild(), false);
  Object.assign(process.env, { NODE_ENV: "production" });
  delete process.env.NEXT_PUBLIC_FUSION_ENV;
  assert.equal(isDevelopmentBuild(), false);
});

test("only the configured origin may recover a stage approval", () => {
  const { isStageRecoveryOrigin } = inPage({ NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN: "https://stage.example.test" });
  assert.equal(isStageRecoveryOrigin("https://stage.example.test"), true);
  for (const origin of ["https://other.example.test", "http://stage.example.test", "https://stage.example.test/", ""])
    assert.equal(isStageRecoveryOrigin(origin), false, origin);
  assert.equal(inPage({ NEXT_PUBLIC_STAGE_RECOVERY_ORIGIN: "" }).isStageRecoveryOrigin("https://stage.example.test"), false);
});

test("a page loads when its build left out a setting it does not ask for", () => {
  assert.equal(inPage({ NEXT_PUBLIC_UNIFIED_ASSET_DATA: "false" }).unifiedAssetDataEnabled(), false);
});
