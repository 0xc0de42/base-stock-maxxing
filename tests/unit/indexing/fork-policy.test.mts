import assert from "node:assert/strict";
import test from "node:test";
import {
  allowsApprovalEvidence,
  allowsStatusRead,
  parseForkProfile,
  simulationVerifier,
} from "../../../backend/src/indexing/fork-policy.js";

const hash = (byte: string) => "0x" + byte.repeat(32);
const fork = {
  profile: "dev",
  chainId: 31337,
  scopeId: "fork:31337",
  generationId: "g1",
  runtimeGeneration: "a".repeat(64),
  pinNumber: 120,
  pinHash: hash("11"),
  instanceId: hash("22"),
  deploymentHash: hash("33"),
  factory: "0x" + "44".repeat(20),
  executor: "0x" + "55".repeat(20),
  headHash: hash("66"),
};
const binding = { fork, implementation: "LocalClankerVaultExecution", policy: 1, verifier: "0x" + "77".repeat(20) };
const row = { binding, observedAtMs: 100, expiresAtMs: 200 };

await test("status sockets allow only their exact private GET targets", () => {
  for (const listener of ["health", "runtime", "deployment"] as const) {
    assert.equal(allowsStatusRead(listener, "GET", "/api/v1/runtime"), listener !== "health");
    assert.equal(allowsStatusRead(listener, "GET", "/api/v1/health"), listener !== "runtime");
    for (const target of ["runtime?extra", "assets", "approval-removal/hash", "assets/route-register", "rpc"]) {
      assert.equal(allowsStatusRead(listener, "GET", "/api/v1/" + target), false);
    }
    for (const method of ["POST", "HEAD", "PUT", "DELETE"]) {
      assert.equal(allowsStatusRead(listener, method, "/api/v1/health"), false);
    }
  }
});

await test("approval evidence is restricted to a matching staging fork and live Base is disabled", () => {
  for (const profile of ["demo", "dev", "stage"]) {
    const expected = parseForkProfile({ ...fork, profile });
    assert.equal(expected.kind, "ok");
    assert.equal(allowsApprovalEvidence(expected.value, { ...fork, profile }), profile === "stage");
    assert.equal(allowsApprovalEvidence(expected.value, { ...fork, profile, instanceId: hash("99") }), false);
  }
  for (const invalid of [
    { profile: "base" },
    { chainId: 8453 },
    { instanceId: undefined },
    { pinHash: hash("00") },
    { registration: true },
  ]) {
    assert.equal(parseForkProfile({ ...fork, ...invalid }).kind, "error");
  }
});

await test("a simulation requires a fresh verifier observation for this exact fork, executor and head", () => {
  assert.deepEqual(simulationVerifier(binding, row, 100), { kind: "ok", value: binding.verifier });
  for (const time of [99, 200, 201, NaN]) assert.equal(simulationVerifier(binding, row, time).kind, "error");
  for (const mismatch of [
    { pinNumber: 121 },
    { generationId: "g2" },
    { headHash: hash("12") },
    { profile: "stage" },
    { chainId: 8453 },
  ]) {
    assert.equal(simulationVerifier({ ...binding, fork: { ...fork, ...mismatch } }, row, 100).kind, "error");
  }
  for (const mismatch of [{ policy: 2 }, { implementation: "ClankerVaultExecution" }, { verifier: fork.factory }]) {
    assert.equal(simulationVerifier(binding, { ...row, binding: { ...binding, ...mismatch } }, 100).kind, "error");
  }
  for (const invalid of [null, undefined, { ...row, signer: "key" }, { ...row, write: true }]) {
    assert.equal(simulationVerifier(binding, invalid, 100).kind, "error");
  }
});
