import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
const compiled = buildSync({
  stdin: {
    contents:
      'export * from "./src/fusion/index/server/identityStore"; export * from "./src/fusion/index/identity"; export { POST } from "./app/api/identity/route";',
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
      typeof import("../../../frontend/src/fusion/index/identity.ts") &
      typeof import("../../../frontend/app/api/identity/route.ts"),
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

test("identity uploads issue the canonical origin across browser host aliases and reject invalid configuration", async () => {
  const cwd = process.cwd();
  const directory = await mkdtemp(path.join(os.tmpdir(), "identity-origin-test-"));
  const previousOrigin = process.env.FUSION_IDENTITY_ORIGIN;
  const previousDeployment = process.env.FUSION_DEPLOYMENT_FILE;
  const previousPublicOrigin = process.env.PUBLIC_APP_ORIGIN;
  try {
    process.chdir(directory);
    delete process.env.PUBLIC_APP_ORIGIN;
    await mkdir("config");
    const deployment = path.join(directory, "config/deployment.json");
    process.env.FUSION_DEPLOYMENT_FILE = deployment;
    await writeFile(deployment, JSON.stringify({
      schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337,
      settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", deploymentBlock: 123,
      contracts: { factory: "0x" + "1".repeat(40), implementation: "0x" + "2".repeat(40), executor: "0x" + "3".repeat(40) },
    }));
    const request = (origin = "http://localhost:13000") => new Request("http://localhost:13000/api/identity", {
      method: "POST", headers: { "content-type": "application/json", host: "localhost:13000", origin },
      body: JSON.stringify({ name: "Basket", symbol: "BSK", description: "Local image", image: "data:image/png;base64,AAAA" }),
    });
    process.env.FUSION_IDENTITY_ORIGIN = "http://127.0.0.1:13000/";
    const canonical = await mod.exports.POST(request());
    assert.equal(canonical.status, 200);
    const responseBody: unknown = await canonical.json();
    assert(responseBody && typeof responseBody === "object" && "uri" in responseBody);
    const { uri } = responseBody;
    assert(typeof uri === "string");
    assert.match(uri, /^http:\/\/127\.0\.0\.1:13000\/api\/identity\/[a-f0-9]{64}$/);
    const { validStoredIdentity } = mod.exports;
    const local = "http://localhost:13000";
    for (const host of [local, "http://127.0.0.1:13000", "http://[::1]:13000"])
      assert.equal(validStoredIdentity(uri, host, 31337), true);
    assert.equal(validStoredIdentity(uri, local, 8453), false);
    for (const other of ["https://localhost:13000", "http://localhost:13001", "http://elsewhere.test:13000"])
      assert.equal(validStoredIdentity(uri, other, 31337), false);
    for (const invalid of [null, "malformed", uri + "?x", uri + "#x", uri.slice(0, -1),
      uri.replace("127.0.0.1", "user@127.0.0.1"), uri.replace("127.0.0.1", "localhost.example"),
      uri.replace("/api/", "/other/../api/")])
      assert.equal(validStoredIdentity(invalid, local, 31337), false);
    assert.equal((await mod.exports.POST(request("http://other.example"))).status, 400);
    delete process.env.FUSION_IDENTITY_ORIGIN;
    const fallback = await mod.exports.POST(request());
    assert.equal(fallback.status, 200);
    assert.match((await fallback.json()).uri, /^http:\/\/localhost:13000\/api\/identity\//);
    for (const invalid of ["", "invalid", "ftp://localhost", "http://user:pass@localhost", "http://localhost/path", "http://localhost/?x=1", "http://localhost/#x"]) {
      process.env.FUSION_IDENTITY_ORIGIN = invalid;
      const response = await mod.exports.POST(request());
      assert.equal(response.status, 500, invalid);
      assert.equal((await response.json()).code, "INVALID_IDENTITY_ORIGIN");
    }
  } finally {
    for (const [key, value] of [["FUSION_IDENTITY_ORIGIN", previousOrigin], ["FUSION_DEPLOYMENT_FILE", previousDeployment], ["PUBLIC_APP_ORIGIN", previousPublicOrigin]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  }
});
