import assert from "node:assert/strict";
import test from "node:test";
import { launchCapability } from "../../../frontend/src/fusion/combined/capability.js";
import type { CombinedPort } from "../../../frontend/src/fusion/combined/types.js";

test("only an explicit combined port selects the combined launch", () => {
  const port = { ownsPortfolio: () => true } as unknown as CombinedPort;
  assert.deepEqual(launchCapability({ combined: port }), { kind: "combined", port });
  assert.deepEqual(launchCapability({}), { kind: "deposit" });
});
