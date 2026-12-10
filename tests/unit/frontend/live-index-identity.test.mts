import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const compiled = buildSync({
  stdin: {
    contents:
      'export * from "./src/fusion/index/server/identityStore"; export * from "./src/fusion/index/identity";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  packages: "external",
});
const mod = {
  exports:
    {} as typeof import("../../../frontend/src/fusion/index/server/identityStore.ts") &
      typeof import("../../../frontend/src/fusion/index/identity.ts"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const { storeIdentity, readIdentity, serializeIdentity, isForkMetadataUri } =
  mod.exports;
test("large uploaded identity round trips without losing image or description; storage is deterministic", async () => {
  const cwd = process.cwd(),
    directory = await mkdtemp(path.join(os.tmpdir(), "identity-test-"));
  try {
    process.chdir(directory);
    const identity = {
      name: "BTC",
      symbol: "BTC",
      description: "A basket ".repeat(1000),
      image: "data:image/png;base64," + "AAAA".repeat(10000),
      links: { twitter: "https://x.com/example" },
    };
    const hash = await storeIdentity(identity);
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(await storeIdentity(identity), hash);
    assert.deepEqual(JSON.parse(await readIdentity(hash)), identity);
    await assert.rejects(readIdentity("../../anything"));
    assert.throws(() =>
      serializeIdentity({ ...identity, image: "javascript:alert(1)" }),
    );
    assert.throws(() =>
      serializeIdentity({
        ...identity,
        description: "a".repeat(6 * 1024 * 1024),
      }),
    );
  } finally {
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  }
});
test("HTTP metadata URIs are limited to the fork and content-addressed metadata path", () => {
  const uri = "http://localhost:3228/api/identity/" + "a".repeat(64);
  assert.equal(isForkMetadataUri(uri, 31337), true);
  assert.equal(isForkMetadataUri(uri, 8453), false);
  assert.equal(isForkMetadataUri(uri + "?x=1", 31337), false);
  assert.equal(
    isForkMetadataUri("http://localhost:3228/anything", 31337),
    false,
  );
});
