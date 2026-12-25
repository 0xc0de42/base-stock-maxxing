import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createPublicConfig } from "../../../frontend/src/fusion/live/server/publicConfig.ts";
import { localEnvironment, settingsFrom, splitEnvironment } from "../../helpers/frontend-settings.mts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const native = {
  schemaVersion: 1, venue: "clanker", chainId: 31337, settlementToken: address(1), deploymentBlock: 12, maxSupply: "100",
  contracts: { factory: address(2), implementation: address(3), executor: address(4), adapter: address(5), guard: address(6),
    inventory: address(7) },
};
const index = {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", deploymentBlock: 34,
  contracts: { factory: address(8), implementation: address(9), executor: address(16) },
};
const publishing = { METADATA_PUBLISHING: "1", PINATA_JWT: "private" };

async function deployment(t: TestContext, value: object) {
  const directory = await mkdtemp(path.join(tmpdir(), "public-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "deployment.json");
  await writeFile(file, JSON.stringify(value));
  return file;
}

async function answer(env: Record<string, string | undefined>) {
  const response = await createPublicConfig(settingsFrom(env))();
  assert.equal(response.status, 200);
  const body: unknown = await response.json();
  assert(body && typeof body === "object");
  return { ...body } as Record<string, unknown>;
}

test("the local app sends its deployment and offers its fork to the wallet, without a setting's value", async t => {
  const env = { ...localEnvironment, ...publishing, FUSION_DEPLOYMENT_FILE: await deployment(t, index) };
  const { manifest, ...body } = await answer(env);
  assert.deepEqual(body, { configured: true, venue: "index", localWalletRpc: "http://127.0.0.1:8545" });
  assert.deepEqual(manifest, index);
});

test("a native deployment is refused with the way to correct it", async t => {
  const env = { ...localEnvironment, FUSION_DEPLOYMENT_FILE: await deployment(t, native) };
  assert.deepEqual(await answer(env),
    { configured: false, message: "Native deployments are no longer supported. Configure an index deployment." });
});

test("refused settings and an unreadable deployment are reported as not configured, without a setting's value", async t => {
  const unconfigured = (message: string) => ({ configured: false, message });
  assert.deepEqual(await answer({ ...localEnvironment, RPC_URL: undefined }),
    unconfigured("RPC_URL is not configured on the server."));
  assert.deepEqual(await answer({ ...localEnvironment, RPC_URL: "https://private.invalid" }),
    unconfigured("Unsupported RPC protocol."));
  assert.deepEqual(await answer({ ...localEnvironment, RPC_MAX_IN_FLIGHT: "private" }), unconfigured("Runtime unavailable"));
  assert.deepEqual(await answer({ ...localEnvironment, FUSION_DEPLOYMENT_FILE: path.join(tmpdir(), "missing", "file.json") }),
    unconfigured("Configured deployment file is unavailable."));

  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 502 }));
  assert.deepEqual(await answer(splitEnvironment), unconfigured("Runtime unavailable"));
});
