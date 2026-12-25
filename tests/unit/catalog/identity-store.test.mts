import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { identityHandler } from "../../../backend/src/identity.ts";
import { relay } from "../../../backend/src/http/reply.ts";
import { recordedLog } from "../../helpers/log.mts";

const origin = "http://localhost:13000";
const identity = { name: "Basket", symbol: "BSKT", description: "" };

/** Serves one identity directory. A request the handler rejects answers 500, as the catalog server does. */
async function store(t: TestContext) {
  const directory = await fs.mkdtemp(join(tmpdir(), "fusion-identity-"));
  const { logger, lines } = recordedLog();
  const handle = identityHandler(directory, origin, logger);
  const server = createServer((request, response) => {
    handle(request, request.url ?? "/").then(
      result => relay(response, result),
      () => response.writeHead(500).end(),
    );
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/api/v1/identity`;
  const publish = () => fetch(url, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(identity),
  });
  return { directory, lines, publish };
}

/** Fails the next rename with `error`. The store's named import sees the replacement. */
function failRename(t: TestContext, error: Error) {
  const rename = t.mock.method(fs, "rename", () => Promise.reject(error), { times: 1 });
  syncBuiltinESMExports();
  t.after(() => {
    rename.mock.restore();
    syncBuiltinESMExports();
  });
  return rename;
}

test("an identity that can't be published leaves no pending file, and the next attempt succeeds", async t => {
  const { directory, lines, publish } = await store(t);
  const rename = failRename(t, Object.assign(new Error("rename failed"), { code: "EIO" }));
  const failed = await publish();
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { code: "IDENTITY_UNAVAILABLE" });
  assert.deepEqual(await fs.readdir(directory), []);
  assert.deepEqual(lines, [{ level: "error", event: "identity.io", code: "EIO" }]);

  const published = await publish();
  assert.equal(published.status, 200);
  const { uri } = await published.json();
  assert.deepEqual(await fs.readdir(directory), [uri.slice(`${origin}/api/identity/`.length) + ".json"]);
});

test("a defect while publishing an identity isn't answered as an unavailable store", async t => {
  const { directory, lines, publish } = await store(t);
  const rename = failRename(t, new Error("defect"));
  assert.equal((await publish()).status, 500);
  assert.equal(rename.mock.callCount(), 1);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.deepEqual(lines, []);
  assert.equal((await publish()).status, 200);
});
