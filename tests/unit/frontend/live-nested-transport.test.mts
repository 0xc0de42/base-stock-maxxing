import { test } from "node:test";
import assert from "node:assert/strict";
import { requestSimulation } from "../../../frontend/src/fusion/index/requestSimulation.ts";
import { nestedActionSchema } from "@fusion/catalog-contracts";

const address = (byte: string) => "0x" + byte.repeat(20);
const action = nestedActionSchema.parse({
  kind: "redeem", sender: address("11"), blockHash: "0x" + "ab".repeat(32),
  vault: address("22"), shares: "12", limit: "9", deadline: "123",
});
const proof = { action, factory: address("33"), target: address("22"), calldataHash: action.blockHash,
  funding: "shares", allowance: "0", usdcBalance: "100", shareBalance: "12", gasUsed: "300000",
  parent: { vault: address("22"), holder: action.sender, shares: "12", cash: "0", gross: "10", net: "9",
    totalFee: "1", protocol: "0", basket: "0", creatorFee: "1", avantis: "0", refund: "0",
    legs: [{ asset: address("44"), amount: "25", usdc: "10", pools: ["pool"] }] }, children: [] };
const request = (body: unknown) => requestSimulation(action, undefined, async () => Response.json(body));

test("simulation transport scopes successful responses to the exact action", async () => {
  const correct = { kind: "ok", value: proof };
  assert.deepEqual(await request(correct), correct);
  for (const patch of [{ sender: address("99") }, { shares: "13" }, { limit: "8" }, { deadline: "124" }]) {
    const swapped = { ...proof, action: { ...action, ...patch } };
    assert.deepEqual(await request({ kind: "ok", value: swapped }), { kind: "error", error: { code: "INCOMPLETE" } });
  }
});

test("simulation errors remain distinguishable from unusable evidence", async () => {
  const stale = { kind: "error", error: { code: "STALE_HASH" } };
  assert.deepEqual(await request(stale), stale);
  assert.deepEqual(await request({ kind: "ok", value: { ...proof, children: null } }),
    { kind: "error", error: { code: "INCOMPLETE" } });
  assert.deepEqual(await requestSimulation(action, undefined, async () => new Response(null, { status: 503 })),
    { kind: "error", error: { code: "RPC_UNAVAILABLE" } });
});
