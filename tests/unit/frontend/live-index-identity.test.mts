import test from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { err, none, ok } from "@fusion/catalog-contracts";
import { localEnvironment, localSettings, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";
const compiled = buildSync({
  stdin: {
    contents:
      'export * from "./src/fusion/index/server/identityStore"; export * from "./src/fusion/index/identity"; export * from "./src/fusion/index/server/identityUpload"; export * from "./src/fusion/index/server/identityRead";',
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
      typeof import("../../../frontend/src/fusion/index/server/identityUpload.ts") &
      typeof import("../../../frontend/src/fusion/index/server/identityRead.ts"),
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
    const stored = await storeIdentity(identity, directory);
    assert(stored.kind === "ok");
    const hash = stored.value;
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(await storeIdentity(identity, directory), ok(hash));
    const read = await readIdentity(hash, directory);
    assert(read.kind === "ok" && read.value.kind === "some");
    assert.deepEqual(JSON.parse(read.value.value), identity);
    assert.deepEqual(await readIdentity("a".repeat(64), directory), ok(none()));
    assert.deepEqual(await readIdentity("../../anything", directory),
      err({ code: "INVALID_IDENTIFIER", message: "Invalid metadata identifier." }));
    const relative = err({ code: "INVALID_DIRECTORY", message: "Invalid identity directory." });
    assert.deepEqual(await storeIdentity(identity, "relative"), relative);
    assert.deepEqual(await readIdentity(hash, "relative"), relative);
    const invalid = err({ code: "INVALID_METADATA", message: "Invalid identity metadata." });
    assert.deepEqual(serializeIdentity({ ...identity, image: "javascript:alert(1)" }), invalid);
    assert.deepEqual(
      serializeIdentity({
        ...identity,
        description: "a".repeat(6 * 1024 * 1024),
      }),
      invalid,
    );
  } finally {
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  }
});
test("the same identity is stored once, and a full or unusable folder is refused with its reason",async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "identity-folder-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const identity = { name: "Basket", symbol: "BSK", description: "Local" };
  const folder = path.join(directory, "identities");
  const [first, second] = await Promise.all([storeIdentity(identity, folder), storeIdentity(identity, folder)]);
  assert(first.kind === "ok");
  assert.deepEqual(second, first);
  assert.deepEqual(await readdir(folder), [first.value + ".json"]);

  await Promise.all(Array.from({ length: 255 }, (_, index) => writeFile(path.join(folder, `other-${index}`), "")));
  assert.deepEqual(await storeIdentity({ ...identity, name: "Other" }, folder),
    err({ code: "STORAGE_FULL", message: "Local metadata storage is full." }));
  assert.equal((await readdir(folder)).length, 256);
  assert.deepEqual(await storeIdentity(identity, folder), first);

  const file = path.join(directory, "file");
  await writeFile(file, "");
  for (const [failed, code] of [
    [await storeIdentity(identity, file), "EEXIST"],
    [await readIdentity(first.value, file), "ENOTDIR"],
  ] as const) {
    assert(failed.kind === "error" && "cause" in failed.error && failed.error.cause instanceof Error);
    assert.equal(failed.error.code, "STORAGE_FAILED");
    assert.equal("code" in failed.error.cause && failed.error.cause.code, code);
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
      FUSION_IDENTITY_DIRECTORY: path.join(directory, "identities"), PUBLIC_APP_ORIGIN: "http://localhost:13000", FUSION_IDENTITY_ORIGIN: "http://127.0.0.1:13000/" }));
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

test("an identity upload with refused settings, or without a reachable Fusion service, is unavailable and stores nothing", async t => {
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
  assert.deepEqual(sent, ["http://backend:3001/api/v1/runtime"]);
});

test("the local app serves a stored identity from the folder in its settings", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "identity-read-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const identity = { name: "Basket", symbol: "BSK", description: "Local" };
  const stored = await storeIdentity(identity, directory);
  assert(stored.kind === "ok");
  const read = mod.exports.createIdentityRead(settingsFrom({ ...localEnvironment, FUSION_IDENTITY_DIRECTORY: directory }));
  const get = (hash: string) =>
    read(new Request("http://127.0.0.1:3000/api/identity/" + hash), { params: Promise.resolve({ hash }) });
  const found = await get(stored.value);
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), identity);
  assert.equal(found.headers.get("content-type"), "application/json");
  assert.equal(found.headers.get("x-content-type-options"), "nosniff");
  assert.equal(found.headers.get("cache-control"), "public, max-age=31536000, immutable");
  for (const hash of ["a".repeat(64), "../../anything"]) {
    const missing = await get(hash);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "Metadata not found");
  }
});

test("a split deployment reads an identity from Fusion, and refused settings read nothing", async t => {
  const sent: string[] = [];
  let reply = () => new Response('{"name":"Basket"}');
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    sent.push(url.href);
    return reply();
  });
  const get = (env: unknown, hash: string) =>
    mod.exports.createIdentityRead(settingsFrom(env))(
      new Request("http://127.0.0.1:34177/api/identity/" + hash), { params: Promise.resolve({ hash }) });
  const hash = "a".repeat(64);
  const found = await get(splitEnvironment, hash);
  assert.equal(found.status, 200);
  assert.equal(await found.text(), '{"name":"Basket"}');
  assert.equal(found.headers.get("content-type"), "application/json");
  assert.equal(found.headers.get("cache-control"), null);
  reply = () => new Response("private detail", { status: 502 });
  const failed = await get(splitEnvironment, hash);
  assert.equal(failed.status, 502);
  assert.equal(await failed.text(), "");
  reply = () => { throw new Error("offline"); };
  assert.equal((await get(splitEnvironment, hash)).status, 503);
  assert.deepEqual(sent, Array(3).fill("http://backend:3001/api/v1/identity/" + hash));
  assert.equal((await get(splitEnvironment, "../runtime")).status, 404);
  assert.equal((await get({ ...localEnvironment, RPC_MAX_IN_FLIGHT: "0" }, hash)).status, 503);
  assert.equal(sent.length, 3);
});
