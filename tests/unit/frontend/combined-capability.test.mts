import assert from "node:assert/strict";
import test from "node:test";
import { launchCapability } from "../../../frontend/src/fusion/combined/capability.js";
import type { CombinedPort } from "../../../frontend/src/fusion/combined/types.js";

const port = { ownsPortfolio: () => true } as unknown as CombinedPort;
const live = { mode: "live" } as const, demo = { mode: "demo" } as const;

test("a combined port selects the combined launch even when a deposit client is also configured", () => {
  const capability = launchCapability({ combined: port, indexClient: {}, backend: live });
  assert.equal(capability.kind, "combined");
  assert.equal(capability.kind === "combined" && capability.port, port);
});

test("without a combined port, A3 runtimes keep their existing launch flows", () => {
  assert.deepEqual(launchCapability({ indexClient: {}, backend: live }), { kind: "legacy-deposit" });
  assert.deepEqual(launchCapability({ backend: live }), { kind: "legacy-native" });
  assert.deepEqual(launchCapability({ backend: demo }), { kind: "legacy-demo" });
});
