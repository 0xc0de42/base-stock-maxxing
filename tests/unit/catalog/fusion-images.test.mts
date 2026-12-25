import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetImageSchema, none, some } from "@fusion/catalog-contracts";
import { createImageReader } from "../../../backend/src/assets/images.ts";
import images from "../../../frontend/config/demo-images.json" with { type: "json" };
import { recordedLog, silentLogger } from "../../helpers/log.mts";
const quiet = { logger: silentLogger };
const inline = (value: unknown) => "data:application/json," + encodeURIComponent(JSON.stringify(value));
test("all 96 configured demo artwork paths survive on-chain metadata without external fetching", async () => {
  const read = createImageReader({ chainId: 31337 }, quiet);
  assert.equal(images.images.length, 96);
  for (const image of images.images) assert.deepEqual(await read(inline({ image: image.path })), some(image.path));
  assert.deepEqual(await createImageReader({ chainId: 8453 }, quiet)(inline({ image: images.images[0].path })), none());
});
test("missing, malformed and unsupported images retain meaningful absence", async () => {
  const read = createImageReader({ chainId: 31337 }, quiet);
  for (const uri of [undefined, null, 1, "data:application/json,%", inline(null), inline({}), inline({ image: 42 }),
    inline({ image: "javascript:alert(1)" }), inline({ image: "//elsewhere.test/image.png" }), inline({ image: "/demo-images/../private" }),
    inline({ image: "data:image/svg+xml;base64,AAAA" }), inline({ image: "https://user:pass@example.com/a" }),
    "data:application/json," + "x".repeat(256 * 1024), "http://127.0.0.1/private", "https://example.com/metadata.json"])
    assert.deepEqual(await read(uri), none());
  assert.deepEqual(await read(inline({ image: "https://images.example.com/a.png" })), some("https://images.example.com/a.png"));
  assert.deepEqual(await read(inline({ image: "ipfs://bafy123/art.png" })), some("https://ipfs.io/ipfs/bafy123/art.png"));
  assert.deepEqual(await read(inline({ image: "data:image/png;base64,YWJj" })), some("data:image/png;base64,YWJj"));
  assert.equal(assetImageSchema.safeParse("data:image/png;base64," + "A".repeat(5 * 1024 * 1024)).success, false);
});
test("configured local identities are bounded, origin-scoped and cached for sixty seconds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fusion-images-"));
  const hash = "a".repeat(64), uri = `http://localhost:13000/api/identity/${hash}`;
  let now = 0;
  const read = createImageReader({ chainId: 31337, identityOrigin: "http://localhost:13000", identityDirectory: directory },
    { ...quiet, now: () => now });
  try {
    await writeFile(join(directory, `${hash}.json`), JSON.stringify({ image: "data:image/png;base64,YWJj" }));
    // A valid frontend upload cannot be enriched until both deployment settings exist.
    for (const context of [{ chainId: 31337 }, { chainId: 31337, identityOrigin: "http://localhost:13000" },
      { chainId: 31337, identityDirectory: directory }]) {
      assert.deepEqual(await createImageReader(context, quiet)(uri), none());
    }
    assert.deepEqual(await read(uri), some("data:image/png;base64,YWJj"));
    await writeFile(join(directory, `${hash}.json`), JSON.stringify({ image: "https://images.example.com/new.png" }));
    assert.deepEqual(await read(uri), some("data:image/png;base64,YWJj"));
    now = 60_001;
    assert.deepEqual(await read(uri), some("https://images.example.com/new.png"));
    for (const changed of [uri.replace("localhost", "127.0.0.1"), uri + "?x=1", uri + "#x", uri.replace(hash, "b".repeat(64))]) assert.deepEqual(await read(changed), none());
    for (const identityOrigin of ["http://user:pass@localhost:13000", "http://localhost:13000/path", "http://localhost:13000?x=1", "http://localhost:13000#x", "ftp://localhost:13000"]) {
      assert.deepEqual(await createImageReader({ chainId: 31337, identityOrigin, identityDirectory: directory }, quiet)(uri), none());
    }
    assert.deepEqual(await createImageReader({ chainId: 8453, identityOrigin: "http://localhost:13000", identityDirectory: directory }, quiet)(uri), none());
    await writeFile(join(directory, `${hash}.json`), "x".repeat(5 * 1024 * 1024 + 1)); now += 60_001;
    assert.deepEqual(await read(uri), none());
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("an identity that can't be read logs the file system's code, and a missing one logs nothing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fusion-images-"));
  const uri = `http://localhost:13000/api/identity/${"a".repeat(64)}`;
  const { logger, lines } = recordedLog();
  const read = (identityDirectory: string) =>
    createImageReader({ chainId: 31337, identityOrigin: "http://localhost:13000", identityDirectory }, { logger })(uri);
  try {
    assert.deepEqual(await read(directory), none());
    assert.deepEqual(lines, []);
    const file = join(directory, "not-a-directory");
    await writeFile(file, "");
    assert.deepEqual(await read(file), none());
    assert.deepEqual(lines, [{ level: "error", event: "identity.io", code: "ENOTDIR" }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
