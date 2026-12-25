import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ok } from "@fusion/catalog-contracts";
import { localEnvironment, localSettings, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";
const compiled = buildSync({
  stdin: {
    contents:
      'export * from "./src/fusion/index/server/identityStore"; export * from "./src/fusion/index/identity"; export * from "./src/fusion/index/server/identityUpload";',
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
      typeof import("../../../frontend/src/fusion/index/server/identityUpload.ts"),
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
  const { createIdentityUpload } = mod.exports;
  try {
    process.chdir(directory);
    await mkdir("config");
    const deployment = path.join(directory, "config/deployment.json");
    await writeFile(deployment, JSON.stringify({
      schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337,
      settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", deploymentBlock: 123,
      contracts: { factory: "0x" + "1".repeat(40), implementation: "0x" + "2".repeat(40), executor: "0x" + "3".repeat(40) },
    }));
    const request = (origin = "http://localhost:13000") => new Request("http://localhost:13000/api/identity", {
      method: "POST", headers: { "content-type": "application/json", host: "localhost:13000", origin },
      body: JSON.stringify({ name: "Basket", symbol: "BSK", description: "Local image", image: "data:image/png;base64,AAAA" }),
    });
    const loaded = localSettings();
    assert(loaded.kind === "ok" && loaded.value.APP_ENV === undefined);
    // The loader accepts one spelling of one origin, so these go to the handler as they are.
    const upload = createIdentityUpload(() => ok({ ...loaded.value, FUSION_DEPLOYMENT_FILE: deployment,
      PUBLIC_APP_ORIGIN: "http://localhost:13000", FUSION_IDENTITY_ORIGIN: "http://127.0.0.1:13000/" }));
    const canonical = await upload(request());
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
    assert.equal((await upload(request("http://other.example"))).status, 400);
    const configured = (FUSION_IDENTITY_ORIGIN: string | undefined) => createIdentityUpload(
      settingsFrom({ ...localEnvironment, FUSION_DEPLOYMENT_FILE: deployment, FUSION_IDENTITY_ORIGIN }));
    assert.equal((await configured(undefined)(request())).status,500);
    for (const invalid of ["", "invalid", "ftp://localhost", "http://user:pass@localhost", "http://localhost/path", "http://localhost/?x=1", "http://localhost/#x"]) {
      const response = await configured(invalid)(request());
      assert.equal(response.status, 500, invalid);
      assert.equal((await response.json()).code, "INVALID_IDENTITY_ORIGIN");
    }
  } finally {
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  }
});

test("an identity upload with refused settings, or without a reachable gateway, is unavailable and stores nothing", async t => {
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    sent.push(url.href);
    return new Response(null, { status: 502 });
  });
  const request = () => new Request("http://127.0.0.1:34177/api/identity", {
    method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1:34177" }, body: "{}",
  });
  for (const env of [{ ...localEnvironment, RPC_MAX_IN_FLIGHT: "0" }, splitEnvironment]) {
    const response = await mod.exports.createIdentityUpload(settingsFrom(env))(request());
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: "IDENTITY_UNAVAILABLE" });
  }
  assert.deepEqual(sent, ["http://gateway:8080/api/v1/runtime"]);
});
