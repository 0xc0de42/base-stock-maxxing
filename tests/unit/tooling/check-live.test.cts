import assert = require("node:assert/strict");
import { test } from "node:test";
import { checkBundle, checkDeployment, checkSettings, publicAccounts, type LiveReads } from "../../../scripts/maintenance/check-live.cts";

const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const manifest = { schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2, chainId: 8453,
  settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", deploymentBlock: 34,
  contracts: { factory: address(8), implementation: address(9), executor: address(16) } };
const reads = (views: Record<string, unknown> = {}, patch: Partial<LiveReads> = {}): LiveReads => ({
  chainId: async () => 8453, hasCode: async () => true,
  view: async (_address, signature) => ({ protocolRecipient: address(99), ...views } as Record<string, unknown>)[signature.split("(")[0]!],
  ...patch,
});
const failed = async (value: unknown, source: LiveReads) =>
  (await checkDeployment(value, source)).filter((finding) => !finding.ok).map((finding) => finding.check);

test("a mainnet deployment with its own fee recipient passes", async () => {
  assert.deepEqual(await failed(manifest, reads()), []);
});
test("a deployment or a node on a test chain fails", async () => {
  assert.deepEqual(await failed({ ...manifest, chainId: 31337 }, reads()), ["deployment chain"]);
  assert.deepEqual(await failed(manifest, reads({}, { chainId: async () => 31337 })), ["node chain"]);
});
test("local contracts, missing code and publicly known accounts fail", async () => {
  const known = [...publicAccounts()];
  assert.equal(known[0], "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");
  assert.deepEqual(await failed(manifest, reads({ MAX_LAUNCH_USDC: 5_000_000n })), ["factory build"]);
  assert.deepEqual(await failed(manifest, reads({ verifier: known[16] })), ["route verifier"]);
  for (const protocolRecipient of [known[0], address(0), undefined])
    assert.deepEqual(await failed(manifest, reads({ protocolRecipient })), ["fee recipient"]);
  assert.deepEqual(await failed(manifest, reads({}, { hasCode: async () => false })),
    ["factory code", "implementation code", "executor code"]);
});
test("a build for another mode, or one with test material, fails", () => {
  const bad = (findings: ReturnType<typeof checkSettings>) => findings.filter((finding) => !finding.ok).map((finding) => finding.check);
  assert.deepEqual(bad(checkSettings({ NEXT_PUBLIC_FUSION_ENV: "production" })), []);
  assert.deepEqual(bad(checkSettings({ EXPECTED_CHAIN_ID: "31337" })), ["build mode", "expected chain"]);
  assert.deepEqual(bad(checkBundle([])), ["built page"]);
  assert.deepEqual(bad(checkBundle([{ name: "a.js", text: '"Apple (demo)"' }])), ["no sample asset names"]);
  assert.deepEqual(bad(checkBundle([{ name: "a.js", text: "clean" }])), []);
});
