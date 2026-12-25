import assert from "node:assert/strict";
import { test } from "node:test";
import { toBeHex } from "ethers";
import { nestedActionSchema, type NestedAction } from "@fusion/catalog-contracts";
import { atBlock } from "../../../backend/src/nested/read.ts";
import type { Rpc } from "../../../backend/src/nested/rpc.ts";
import { createSimulator } from "../../../backend/src/nested/simulation.ts";
import { factoryAbi, reconcileTrace, tokenAbi, usdc, vaultAbi } from "../../../backend/src/nested/trace.ts";

const sender = toBeHex(1, 20), vault = toBeHex(2, 20), implementation = toBeHex(3, 20);
const child = toBeHex(4, 20), executor = toBeHex(5, 20), blockHash = toBeHex(1, 32);
const action: NestedAction = { kind: "redeem", sender, vault, shares: "100", limit: "1", deadline: "9999", blockHash };
const data = vaultAbi.encodeFunctionData("redeemQuote", [100, 1, 9999]);
function event(name: string, args: unknown[]) {
  const fragment = vaultAbi.getEvent(name);
  assert.ok(fragment);
  return { address: vault, ...vaultAbi.encodeEventLog(fragment, args) };
}
const fees = event("FeeAllocated", [sender, false, 100, 2, 0, 1, 1, 0, 0, 0]);
const trade = event("Redeemed", [sender, 100, 98, [90, 0]]);
const body = { type: "DELEGATECALL", from: vault, to: implementation, gasUsed: "0x1", input: data, logs: [fees, trade] };
const trace = { type: "CALL", from: sender, to: vault, input: data, gasUsed: "0x2", output: toBeHex(98, 32), calls: [body] };
const review = { action, data, target: vault, vault, implementation, executor,
  positions: new Map([[vault, { assets: [usdc, child], amounts: [90n, 0n], cash: 10n }]]),
  resolve: async (): Promise<never> => assert.fail("No swaps expected") };

test("a tiny redemption distinguishes retained cash, direct USDC and a skipped child", async () => {
  const proof = await reconcileTrace(trace, review);
  assert.equal(proof.kind, "ok");
  assert.equal(proof.value.parent.cash, "10");
  assert.deepEqual(proof.value.children, []);
  assert.deepEqual(proof.value.parent.legs, [
    { asset: usdc, amount: "90", usdc: "90", pools: [] }, { asset: child, amount: "0", usdc: "0", pools: [] },
  ]);
});

test("incomplete, reverted and ambiguous evidence cannot authorize a quote", async () => {
  for (const call of [{ ...body, logs: [trade] }, { ...body, logs: [fees, fees, trade] }, { ...body, error: "revert" }]) {
    assert.deepEqual(await reconcileTrace({ ...trace, calls: [call] }, review), { kind: "error", error: { code: "INCOMPLETE" } });
  }
  assert.deepEqual(await reconcileTrace({ ...trace, error: "execution reverted" }, review),
    { kind: "error", error: { code: "REVERTED" } });
});

test("simulation refuses caller-supplied RPC options and oversized creation", async () => {
  const simulate = createSimulator({ rpcUrl: "http://127.0.0.1:1", factory: vault, implementation, baseBlock: 1, baseHash: blockHash });
  assert.deepEqual(await simulate({ ...action, stateOverrides: {} }), { kind: "error", error: { code: "INVALID_ACTION" } });
  const create = { kind: "create", sender, blockHash, deadline: "1", limit: "5000000", name: "Basket", symbol: "B",
    metadataURI: "", salt: blockHash, assets: [child], amounts: ["1"], weights: [5000, 5000, 0, 0, 0],
    fees: { depositRate: 2000000, withdrawalRate: 2000000, accumulationBps: 5000 } };
  assert.ok(nestedActionSchema.safeParse(create).success);
  assert.ok(!nestedActionSchema.safeParse({ ...create, limit: "5000001" }).success);
  assert.ok(!nestedActionSchema.safeParse({ ...create, assets: Array.from({ length: 11 }, (_, i) => toBeHex(i + 1, 20)),
    amounts: Array(11).fill("1") }).success);
});

test("cancelled and timed out simulations fail closed before reading a position", async () => {
  const simulate = createSimulator({ rpcUrl: "http://127.0.0.1:1", factory: vault, implementation, baseBlock: 1, baseHash: blockHash });
  assert.deepEqual(await simulate(action, AbortSignal.abort()), { kind: "error", error: { code: "CANCELLED" } });
  const timeout = AbortSignal.abort(new DOMException("deadline", "TimeoutError"));
  assert.deepEqual(await simulate(action, timeout), { kind: "error", error: { code: "TIMEOUT" } });
});

test("a mismatched head is rejected before any contract call", async t => {
  const simulate = createSimulator({ rpcUrl: "http://127.0.0.1:1", factory: vault, implementation, baseBlock: 1, baseHash: blockHash });
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: { body: string }) => {
    const { method, params } = JSON.parse(options.body);
    methods.push(method);
    const result = method === "eth_chainId" ? "0x7a69" :
      { number: "0x1", hash: params[0] === "latest" ? toBeHex(2, 32) : blockHash };
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  assert.deepEqual(await simulate(action), { kind: "error", error: { code: "STALE_HASH" } });
  assert.deepEqual(methods, ["eth_chainId", "eth_getBlockByNumber", "eth_getBlockByNumber"]);
});

/** Answers a view call by contract, function and arguments. An unlisted call fails the test. */
function answer(answers: Record<string, unknown>, to: string, data: string): string {
  for (const abi of [factoryAbi, vaultAbi, tokenAbi]) {
    const call = abi.parseTransaction({ data });
    if (!call) continue;
    const key = `${to} ${call.name}(${call.args.join()})`.toLowerCase();
    assert.ok(key in answers, `Unexpected call: ${key}`);
    return abi.encodeFunctionResult(call.fragment, [answers[key]]);
  }
  return assert.fail(`Unknown function: ${data}`);
}

test("a redemption reads each contract at the pinned block and reports the proved quote", async t => {
  const factory = toBeHex(6, 20);
  const answers: Record<string, unknown> = {
    [`${factory} executionversion()`]: 6n, [`${factory} implementation()`]: implementation,
    [`${factory} settlementtoken()`]: usdc, [`${factory} executor()`]: executor,
    [`${factory} isvault(${vault})`]: true, [`${factory} isvault(${usdc})`]: false, [`${factory} isvault(${child})`]: true,
    [`${child} nestingdepth()`]: 0n,
    [`${vault} constituents()`]: [usdc, child], [`${vault} previewredeem(100)`]: [90n, 0n], [`${vault} previewcash(100,false)`]: 10n,
    [`${usdc} balanceof(${sender})`]: 5n, [`${vault} balanceof(${sender})`]: 100n, [`${usdc} allowance(${sender},${vault})`]: 7n,
  };
  t.mock.method(globalThis, "fetch", async (_url: string, options: { body: string }) => {
    const { method, params } = JSON.parse(options.body);
    if (method === "eth_call") assert.deepEqual(params.slice(1), ["0x1"]);
    const result = method === "eth_chainId" ? "0x7a69" : method === "eth_getBlockByNumber" ? { number: "0x1", hash: blockHash } :
      method === "eth_call" ? answer(answers, params[0].to, params[0].data) : trace;
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  const simulate = createSimulator({ rpcUrl: "http://127.0.0.1:1", factory, implementation, baseBlock: 1, baseHash: blockHash });
  const proof = await simulate(action);
  assert.equal(proof.kind, "ok", JSON.stringify(proof));
  const { target, funding, usdcBalance, shareBalance, allowance, parent } = proof.value;
  assert.deepEqual({ target, funding, usdcBalance, shareBalance, allowance, net: parent.net },
    { target: vault, funding: "shares", usdcBalance: "5", shareBalance: "100", allowance: "7", net: "98" });

  answers[`${factory} isvault(${vault})`] = false;
  assert.deepEqual(await simulate(action), { kind: "error", error: { code: "WRONG_FACTORY" } });
  answers[`${factory} isvault(${vault})`] = true;
  answers[`${child} nestingdepth()`] = 1n;
  assert.deepEqual(await simulate(action), { kind: "error", error: { code: "INVALID_ACTION" } });
});

test("a simulated approval counts only when reads under its override confirm it", async () => {
  const slot = toBeHex(9, 32);
  const override = { [usdc]: { stateDiff: { [slot]: toBeHex(50, 32) } } };
  const node = (storage: Record<string, string>, approved: bigint): Rpc => async (method, params) => {
    if (method === "debug_traceCall") return { kind: "ok", value: { post: { [usdc]: { storage } } } };
    assert.deepEqual(params.slice(1), ["0x1", override]);
    const { to, data: input } = params[0] as { to: string; data: string };
    return { kind: "ok", value: answer({ [`${usdc} allowance(${sender},${vault})`]: approved,
      [`${usdc} balanceof(${sender})`]: 80n }, to, input) };
  };
  const approve = (rpc: Rpc, balance: bigint) => atBlock(rpc, "0x1", vault).approval(sender, vault, 50n, balance);
  const approved = { [slot]: toBeHex(50, 32) };
  const unsupported = { kind: "error", error: { code: "UNSUPPORTED" } };
  assert.deepEqual(await approve(node(approved, 50n), 80n), { kind: "ok", value: override });
  assert.deepEqual(await approve(node(approved, 49n), 80n), unsupported);
  assert.deepEqual(await approve(node(approved, 50n), 81n), unsupported);
  assert.deepEqual(await approve(node({ ...approved, [toBeHex(10, 32)]: toBeHex(1, 32) }, 50n), 80n), unsupported);
});
