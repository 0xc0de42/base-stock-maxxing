import assert from "node:assert/strict";
import { test } from "node:test";
import { readAppConfiguration } from "../../../frontend/src/fusion/shell/appConfiguration.ts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const settlementToken = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const manifest = {
  schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 31337, settlementToken, deploymentBlock: 34,
  contracts: { factory: address(8), implementation: address(9), executor: address(16) },
};
const native = {
  schemaVersion: 1, venue: "clanker", chainId: 31337, settlementToken, deploymentBlock: 12, maxSupply: "100",
  contracts: { factory: address(2), implementation: address(3), executor: address(4), adapter: address(5), guard: address(6),
    inventory: address(7) },
};
const localWalletRpc = "http://127.0.0.1:8545";
const invalid = (message: string) => ({ code: "INVALID_DEPLOYMENT", message });

function refused(answer: unknown) {
  const read = readAppConfiguration(answer);
  assert(read.kind === "error", "the page must not start");
  return read.error;
}

test("the page starts with the deployment exactly as the server checked it", () => {
  for (const extra of [{ localWalletRpc }, {}]) {
    const read = readAppConfiguration({ configured: true, venue: "index", manifest, ...extra });
    assert(read.kind === "ok");
    assert.deepEqual(JSON.parse(JSON.stringify(read.value)), { manifest, ...extra });
  }
});

test("an incomplete, native or unreadable deployment doesn't start the page, and the reason is typed", () => {
  const served = (patch: object) => ({ configured: true, manifest: { ...manifest, ...patch } });
  assert.deepEqual(refused(served({ contracts: { factory: address(8) } })), invalid("Missing deployment address."));
  for (const patch of [{ contracts: undefined }, { deploymentBlock: undefined }, { executionVersion: 999 }])
    assert.equal(refused(served(patch)).code, "INVALID_DEPLOYMENT", JSON.stringify(patch));
  assert.equal(refused({ configured: true, manifest: native }).code, "INVALID_DEPLOYMENT");
  assert.deepEqual(refused({ ...served({}), localWalletRpc: 8545 }), invalid("The local wallet RPC must be text."));
  for (const unreadable of ["text", 7, [manifest]])
    assert.deepEqual(refused({ configured: true, manifest: unreadable }), invalid("Invalid deployment configuration."));
});

test("a deployment is incomplete without any one of its required fields, and the page doesn't start with it", () => {
  const vault = { ...manifest, issuanceModel: "clanker-vault", executionVersion: 5 };
  const strategy = { ...vault, executionVersion: 6, routePolicyVersion: 1, preview: address(17), routeConfigHash: "0x" + "1".repeat(64) };
  const without = (fields: object, name: string) => Object.fromEntries(Object.entries(fields).filter(([key]) => key !== name));
  for (const complete of [manifest, vault, strategy]) {
    const kind = `${complete.issuanceModel} ${complete.executionVersion}`;
    assert.equal(readAppConfiguration({ configured: true, manifest: complete }).kind, "ok", kind);
    for (const name of Object.keys(complete))
      assert.equal(refused({ configured: true, manifest: without(complete, name) }).code, "INVALID_DEPLOYMENT", `${kind} without ${name}`);
    for (const name of Object.keys(complete.contracts)) {
      const contracts = without(complete.contracts, name);
      assert.deepEqual(refused({ configured: true, manifest: { ...complete, contracts } }), invalid("Missing deployment address."),
        `${kind} without ${name}`);
    }
  }
  // An earlier deployment is opened too, so it has to be complete as well.
  const earlier = { ...manifest, contracts: { ...manifest.contracts, factory: address(18) } };
  const answer = (previousIndexDeployment: object) => ({ configured: true, manifest: { ...strategy, previousIndexDeployment } });
  assert.equal(readAppConfiguration(answer(earlier)).kind, "ok");
  assert.deepEqual(refused(answer({ ...earlier, contracts: without(earlier.contracts, "executor") })), invalid("Missing deployment address."));
});

test("an answer without a deployment gives the server's reason, or says that it is missing", () => {
  const missing = { code: "NOT_CONFIGURED", message: "Deployment configuration is missing." };
  assert.deepEqual(refused({ configured: false, message: "Runtime unavailable" }), { ...missing, message: "Runtime unavailable" });
  for (const answer of [null, undefined, "text", 7, [], {}, { configured: true }, { configured: false, manifest },
    { configured: false, message: { private: true } }])
    assert.deepEqual(refused(answer), missing);
});
