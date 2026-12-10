import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
const compiled = buildSync({
  entryPoints: [
    fileURLToPath(
      new URL("../../../scripts/demo/demo-images.ts", import.meta.url),
    ),
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const loaded = {
  exports: {} as typeof import("../../../scripts/demo/demo-images.ts"),
};
Function(
  "require",
  "module",
  "exports",
  compiled.outputFiles[0].text,
)(createRequire(import.meta.url), loaded, loaded.exports);
const { loadDemoImages, demoImageMetadata } = loaded.exports;
test("all 96 ranked images match their downloaded bytes and fit in minted metadata", () => {
  const catalog = loadDemoImages(
    fileURLToPath(
      new URL("../../../frontend/config/demo-images.json", import.meta.url),
    ),
  );
  assert.equal(catalog.images.length, 96);
  assert.equal(new Set(catalog.images.map((image) => image.id)).size, 96);
  assert.match(catalog.digest, /^[a-f0-9]{64}$/);
  for (const image of catalog.images) {
    const uri = demoImageMetadata("Broad Market 16", "D002O", image);
    assert(Buffer.byteLength(uri) <= 2048);
    const data = JSON.parse(
      decodeURIComponent(uri.slice("data:application/json,".length)),
    );
    assert.equal(data.image, image.path);
    assert.equal(data.external_url, image.sourcePage);
    assert.equal(data.name, "Broad Market 16");
    assert.equal(data.symbol, "D002O");
  }
});
