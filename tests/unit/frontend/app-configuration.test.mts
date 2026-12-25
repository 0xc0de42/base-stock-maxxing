import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfiguration } from "../../../frontend/src/fusion/live/deploymentConfiguration.ts";
import type { DeploymentManifest } from "../../../frontend/src/fusion/live/types.ts";
import { readAppConfiguration } from "../../../frontend/src/fusion/shell/appConfiguration.ts";
import { testDouble } from "../../helpers/test-double.cts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const native = {
  schemaVersion: 1, venue: "clanker", chainId: 31337, settlementToken: usdc, deploymentBlock: 12, maxSupply: "100",
  native: { factory: address(20) }, usdtRouter: address(21), executionEnabled: false,
  contracts: { factory: address(2), implementation: address(3), executor: address(4), adapter: address(5), guard: address(6),
    inventory: address(7) },
  assets: [{ address: address(30), label: "TEST", assetClass: "stock" }],
};
const index = {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, settlementToken: usdc, deploymentBlock: 34,
  contracts: { factory: address(8), implementation: address(9), executor: address(16) },
};
const localWalletRpc = "http://127.0.0.1:8545";

/** What the server sends for a native deployment: its checked configuration, as JSON. */
function served(extra: object = {}) {
  const configuration = validateConfiguration(testDouble<DeploymentManifest>({ ...native, ...extra }));
  const answer = { configured: true, ...configuration, venue: "clanker", manifest: configuration.deployments.clanker, localWalletRpc };
  return JSON.parse(JSON.stringify(answer));
}
function started(answer: unknown) {
  const read = readAppConfiguration(answer);
  assert(read.kind === "ok", read.kind === "error" ? read.error.message : undefined);
  return JSON.parse(JSON.stringify(read.value));
}
function refused(answer: unknown) {
  const read = readAppConfiguration(answer);
  assert(read.kind === "error", "the page must not start");
  return read.error;
}

test("the page starts with the deployment exactly as the server checked it", () => {
  const answer = served();
  assert.deepEqual(started(answer),
    { kind: "native", manifest: answer.manifest, deployments: { clanker: answer.manifest }, localWalletRpc });
  // Reading the chain is possible while transactions are off. The page must not turn them on.
  assert.equal(started(answer).manifest.executionEnabled, false);

  const combined = served({ indexDeployment: index });
  assert.deepEqual(started(combined).indexDeployment, combined.indexDeployment);
  assert.equal(started(combined).indexDeployment.contracts.factory, address(8));
});

test("a single manifest without a bundle starts the page, and so does an index", () => {
  const single = started({ configured: true, manifest: native });
  assert.equal(single.kind, "native");
  assert.deepEqual(single.deployments, { clanker: single.manifest });
  assert.deepEqual(started({ configured: true, manifest: index, localWalletRpc }), { kind: "index", manifest: index, localWalletRpc });
});

test("a native deployment is incomplete, so the page doesn't start and the reason is typed", () => {
  const invalid = (message: string) => ({ code: "INVALID_DEPLOYMENT", message });
  const manifest = (patch: object) => ({ configured: true, manifest: { ...native, ...patch } });
  const { guard: _guard, ...unguarded } = native.contracts;
  assert.deepEqual(refused(manifest({ contracts: undefined })), invalid("Deployment address is missing."));
  assert.deepEqual(refused(manifest({ contracts: unguarded })), invalid("Deployment address is missing."));
  assert.deepEqual(refused(manifest({ contracts: { ...native.contracts, guard: address(0) } })),
    invalid("Deployment contains placeholder addresses."));
  assert.deepEqual(refused(manifest({ venue: undefined })), invalid("Invalid deployment configuration."));
  assert.deepEqual(refused(manifest({ maxSupply: undefined })), invalid("Invalid fixed share supply."));
  assert.deepEqual(refused(manifest({ deploymentBlock: undefined })),
    invalid("A confirmed deploymentBlock is required for factory discovery."));
  assert.deepEqual(refused({ ...served(), deployments: {} }), invalid("The default launchpad is not configured."));
  assert.deepEqual(refused({ ...served(), defaultVenue: "gone" }), invalid("Invalid deployment configuration."));
  assert.deepEqual(refused({ ...served(), localWalletRpc: 8545 }), invalid("The local wallet RPC must be text."));
});

test("an index deployment is incomplete, alone or next to a native one", () => {
  const incomplete = { ...index, contracts: { factory: address(8) } };
  for (const answer of [{ configured: true, manifest: incomplete }, { ...served(), indexDeployment: incomplete }])
    assert.deepEqual(refused(answer), { code: "INVALID_DEPLOYMENT", message: "Missing deployment address." });
  assert.equal(refused({ configured: true, manifest: { ...index, contracts: undefined } }).message, "Invalid index deployment.");
});

test("an answer without a deployment gives the server's reason, or says that it is missing", () => {
  const missing = { code: "NOT_CONFIGURED", message: "Deployment configuration is missing." };
  assert.deepEqual(refused({ configured: false, message: "Runtime unavailable" }), { ...missing, message: "Runtime unavailable" });
  for (const answer of [null, undefined, "text", 7, [], {}, { configured: true }, { configured: false, manifest: native },
    { configured: false, message: { private: true } }])
    assert.deepEqual(refused(answer), missing);
  for (const manifest of ["text", 7, [native]])
    assert.deepEqual(refused({ configured: true, manifest }),
      { code: "INVALID_DEPLOYMENT", message: "Invalid deployment configuration." });
});
