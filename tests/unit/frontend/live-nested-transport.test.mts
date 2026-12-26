import { test } from "node:test";
import assert from "node:assert/strict";
import { checkInvocation } from "../../../frontend/src/fusion/index/orderedQuote.ts";
import { requestSimulation } from "../../../frontend/src/fusion/index/requestSimulation.ts";
import type { IndexFeeQuote } from "../../../frontend/src/fusion/index/types.ts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import { nestedActionSchema, type NestedSimulation } from "@fusion/catalog-contracts";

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

test("a proof matches a fee quote only when both or neither have an allocator amount", async () => {
  const settlement = asAddress(address("44"));
  const { avantis: _, ...plain } = { ...proof.parent, legs: [{ asset: settlement, amount: "10", usdc: "10", pools: [] }] };
  // A reply without the amount passes the transport, and the amount stays absent.
  const reply = await request({ kind: "ok", value: { ...proof, parent: plain } });
  assert.equal(reply.kind, "ok");
  assert.ok(!("avantis" in reply.value.parent));
  const rows = [{ token: { address: settlement, name: "USD Coin", symbol: "USDC", decimals: 6 }, amount: 10n,
    route: { kind: "index" as const, address: settlement } }];
  const fees = { gross: 10n, total: 1n, protocol: 0n, creator: 1n, accumulation: 0n };
  const strategy = { weights: [0, 10_000, 0, 0, 0] as const, avantis: 0n };
  const check = (value: NestedSimulation["parent"], quote: IndexFeeQuote) =>
    checkInvocation({ value, rows, cash: 0n, fees: quote, depositRate: 2_000_000n, settlement, buy: false }).kind;
  assert.equal(check(plain, fees), "ok");
  assert.equal(check({ ...plain, avantis: "0" }, { ...fees, strategy }), "ok");
  assert.equal(check({ ...plain, avantis: "0" }, fees), "error");
  assert.equal(check(plain, { ...fees, strategy }), "error");
  assert.equal(check({ ...plain, avantis: "1" }, { ...fees, strategy }), "error");
});

test("simulation errors remain distinguishable from unusable evidence", async () => {
  const stale = { kind: "error", error: { code: "STALE_HASH" } };
  assert.deepEqual(await request(stale), stale);
  assert.deepEqual(await request({ kind: "ok", value: { ...proof, children: null } }),
    { kind: "error", error: { code: "INCOMPLETE" } });
  assert.deepEqual(await requestSimulation(action, undefined, async () => new Response(null, { status: 503 })),
    { kind: "error", error: { code: "RPC_UNAVAILABLE" } });
});
