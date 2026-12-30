import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { err, none, ok } from "@fusion/catalog-contracts";
import { apiListener, apiHeaders } from "../helpers/api-listener.mts";
import { decodeRuntime, publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { splitEnvironment } from "../helpers/frontend-settings.mts";
import type { IndexedStatus } from "../../backend/src/indexing/health.js";

const pin = { chainId: 8453, blockNumber: 1, blockHash: "0x" + "ab".repeat(32) } as const;
const manifest = {
  schemaVersion: 1,
  issuanceModel: "deposit",
  executionVersion: 2,
  chainId: 31337,
  deploymentBlock: 2,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  contracts: {
    factory: "0x" + "1".repeat(40),
    implementation: "0x" + "2".repeat(40),
    executor: "0x" + "3".repeat(40),
  },
  privateKey: "must-never-leave-host",
};

function verifiedStatus(): IndexedStatus {
  const result = publicRuntime(pin, manifest);
  assert.equal(result.kind, "ok");
  return {
    runtime: result.value,
    indexGeneration: "g1",
    coverage: {
      execution: { number: 2, hash: pin.blockHash, verifiedAtMs: 1 },
      local: none(),
      scheduled: none(),
      base: none(),
    },
    capabilities: { routeCheck: true, routeRegistration: false },
  };
}

test("runtime endpoint publishes parsed fields only and fails closed on lost readiness", async (t) => {
  let ready = true;
  const server = apiListener({
    status: async () => (ready ? ok(verifiedStatus()) : err({ code: "INDEX_UNAVAILABLE" })),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const path = "http://127.0.0.1:" + address.port + "/api/v1/runtime";
  const response = await fetch(path, { headers: apiHeaders });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.doesNotMatch(text, /must-never-leave-host/);
  const decoded = decodeRuntime(JSON.parse(text));
  assert.equal(decoded.kind, "ok");
  assert.equal(decoded.value.manifest.contracts.factory, manifest.contracts.factory);
  ready = false;
  assert.equal((await fetch(path, { headers: apiHeaders })).status, 503);
  assert.equal((await fetch(path, { headers: apiHeaders, method: "POST" })).status, 404);
});

test("runtime generation binds the pin and the deployed contracts", () => {
  const result = publicRuntime(pin, manifest);
  assert.equal(result.kind, "ok");
  const other = { ...pin, blockHash: "0x" + "cd".repeat(32) };
  assert.equal(decodeRuntime({ ...result.value, pin: other }).kind, "error");
  assert.equal(decodeRuntime({ ...result.value, manifest: { ...manifest, deploymentBlock: 3 } }).kind, "error");
  assert.equal(decodeRuntime({ ...result.value, version: 2 }).kind, "error");
  assert.equal(publicRuntime(pin, { ...manifest, chainId: 8453 }).kind, "error");
});

test("identities persist across backend replacements and reject bad origins or corruption", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "split-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const origin = splitEnvironment.PUBLIC_APP_ORIGIN;
  assert(origin);
  async function start() {
    const server = apiListener({ status: async () => ok(verifiedStatus()) }, directory);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    return {
      url: "http://127.0.0.1:" + address.port + "/api/v1/identity",
      close() {
        server.closeAllConnections();
        server.close();
      },
    };
  }
  const first = await start();
  t.after(first.close);
  const doc = { name: "Example", symbol: "EX", description: "test" };
  const post = (source: string, body: object) =>
    fetch(first.url, {
      method: "POST",
      headers: { ...apiHeaders, origin: source },
      body: JSON.stringify(body),
    });
  assert.equal((await post("https://other.example.com", doc)).status, 403);
  assert.equal((await post(origin, { ...doc, image: "javascript:alert(1)" })).status, 400);
  const body: unknown = await (await post(origin, doc)).json();
  assert(body && typeof body === "object" && "uri" in body && typeof body.uri === "string");
  assert(body.uri.startsWith(origin + "/api/identity/"));
  assert.deepEqual(await (await post(origin, doc)).json(), body);
  const hash = body.uri.split("/").pop();
  assert(hash && /^[0-9a-f]{64}$/.test(hash));
  first.close();
  const second = await start();
  t.after(second.close);
  const url = second.url + "/" + hash;
  assert.deepEqual(await (await fetch(url, { headers: apiHeaders })).json(), doc);
  await writeFile(join(directory, hash + ".json"), "{}");
  assert.equal((await fetch(url, { headers: apiHeaders })).status, 503);
});
