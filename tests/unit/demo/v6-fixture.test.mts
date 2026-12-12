import { strict as assert } from "node:assert";
import test from "node:test";
import { checkEnvironment, pinFile, origin, restoredBlock, rpc } from "../../../scripts/demo/v6-fixture.mts";

test("V6 browser uses only the dedicated local RPC, origin and pin", () => {
  const env = { DISPOSABLE_VAULT_FORK: "1", LOCAL_BASE_RPC_URL: rpc, FRONTEND_URL: origin, FUSION_BASE_FORK_FILE: pinFile };
  assert.equal(checkEnvironment(env).kind, "ok");
  for (const port of [8545, 18545, 18547]) {
    assert.equal(checkEnvironment({ ...env, LOCAL_BASE_RPC_URL: "http://127.0.0.1:" + port }).kind, "error");
  }
  for (const change of [
    { FRONTEND_URL: "http://127.0.0.1:3000" },
    { LOCAL_BASE_RPC_URL: "https://mainnet.base.org" },
    { FUSION_BASE_FORK_FILE: "test-results/vault-strategies/base-pin.json" },
    { DISPOSABLE_VAULT_FORK: "0" },
  ]) assert.deepEqual(checkEnvironment({ ...env, ...change }), { kind: "error", error: "WRONG_BROWSER_FIXTURE" });
});

test("replaying V6 acceptance requires a verified restoration bound to the same operator and fork", () => {
  const instance = "0x" + "11".repeat(32);
  const configuration = "0x" + "22".repeat(32);
  const journal = { configuration, instance };
  const restored = { block: 68001415, blockHash: "0x" + "33".repeat(32), balancesVerified: true };
  const proof = { configuration, settings: { instance }, checks: { restored }, status: "verified" };
  assert.deepEqual(restoredBlock(proof, journal, instance), { kind: "ok", value: restored });
  for (const override of [
    { status: "failed" }, { configuration: instance }, { settings: { instance: configuration } },
    { checks: { restored: { ...restored, balancesVerified: false } } },
  ]) assert.equal(restoredBlock({ ...proof, ...override }, journal, instance).kind, "error");
  assert.equal(restoredBlock(proof, journal, configuration).kind, "error");
});
