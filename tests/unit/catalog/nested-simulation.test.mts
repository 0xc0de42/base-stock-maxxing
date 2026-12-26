import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface, keccak256, toBeHex } from "ethers";
import { nestedActionSchema, type NestedAction } from "@fusion/catalog-contracts";
import { createNestedHandler } from "../../../backend/src/nested/http.ts";
import { atBlock } from "../../../backend/src/nested/read.ts";
import type { Rpc } from "../../../backend/src/nested/rpc.ts";
import { createSimulator } from "../../../backend/src/nested/simulation.ts";
import { factoryAbi, reconcileTrace, tokenAbi, usdc, vaultAbi } from "../../../backend/src/nested/trace.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import { silentLogger } from "../../helpers/log.mts";

const sender = toBeHex(1, 20), vault = toBeHex(2, 20), implementation = toBeHex(3, 20);
const child = toBeHex(4, 20), executor = toBeHex(5, 20), blockHash = toBeHex(1, 32);
const action: NestedAction = { kind: "redeem", sender, vault, shares: "100", limit: "1", deadline: "9999", blockHash };
const data = vaultAbi.encodeFunctionData("redeemQuote", [100, 1, 9999]);
function event(name: string, args: unknown[], abi = vaultAbi, address = vault) {
  const fragment = abi.getEvent(name);
  assert.ok(fragment);
  return { address, ...abi.encodeEventLog(fragment, args) };
}
interface Fee { isDeposit: boolean; gross: number; total: number; protocol: number; creator: number; basket: number }
function charge({ isDeposit, gross, total, protocol, creator, basket }: Fee) {
  return [event("FeeCharged", [sender, isDeposit, gross, total, protocol, creator, basket])];
}
const exitFee: Fee = { isDeposit: false, gross: 100, total: 2, protocol: 0, creator: 1, basket: 1 };
const trade = event("Redeemed", [sender, 100, 98, [90, 0]]);
function redemption(logs = [...charge(exitFee), trade]) {
  const body = { type: "DELEGATECALL", from: vault, to: implementation, gasUsed: "0x1", input: data, logs };
  const trace = { type: "CALL", from: sender, to: vault, input: data, gasUsed: "0x2", output: toBeHex(98, 32), calls: [body] };
  const review = { executionVersion: 5 as const, action, data, target: vault, vault, implementation, executor,
    positions: new Map([[vault, { assets: [usdc, child], amounts: [90n, 0n], cash: 10n }]]),
    resolve: async (): Promise<never> => assert.fail("No swaps expected") };
  return { body, trace, review };
}
const incomplete = { kind: "error", error: { code: "INCOMPLETE" } };
const config = { rpcUrl: "http://127.0.0.1:1", executionVersion: 5 as const, implementation, baseBlock: 1, baseHash: blockHash };

test("a tiny redemption distinguishes retained cash, direct USDC and a skipped child", async () => {
  const { trace, review } = redemption();
  const proof = await reconcileTrace(trace, review);
  assert.equal(proof.kind, "ok");
  assert.equal(proof.value.parent.cash, "10");
  assert.deepEqual(proof.value.children, []);
  assert.deepEqual(proof.value.parent.legs, [
    { asset: usdc, amount: "90", usdc: "90", pools: [] }, { asset: child, amount: "0", usdc: "0", pools: [] },
  ]);
});

test("incomplete, reverted and ambiguous evidence cannot authorize a quote", async () => {
  const { body, trace, review } = redemption();
  const fees = charge(exitFee);
  for (const call of [{ ...body, logs: [trade] }, { ...body, logs: [...fees, ...fees, trade] }, { ...body, error: "revert" }]) {
    assert.deepEqual(await reconcileTrace({ ...trace, calls: [call] }, review), incomplete);
  }
  assert.deepEqual(await reconcileTrace({ ...trace, error: "execution reverted" }, review),
    { kind: "error", error: { code: "REVERTED" } });
});

test("the fee event must explain the whole charge", async () => {
  const plain = redemption();
  const plainProof = await reconcileTrace(plain.trace, plain.review);
  assert.equal(plainProof.kind, "ok");
  const { protocol, basket, creatorFee, totalFee } = plainProof.value.parent;
  assert.deepEqual({ protocol, basket, creatorFee, totalFee }, { protocol: "0", basket: "1", creatorFee: "1", totalFee: "2" });
  const mismatch = redemption([...charge({ ...exitFee, basket: 0 }), trade]);
  assert.deepEqual(await reconcileTrace(mismatch.trace, mismatch.review), incomplete);
});

test("simulation refuses caller-supplied RPC options and oversized creation", async () => {
  const simulate = createSimulator({ ...config, factory: vault });
  assert.deepEqual(await simulate({ ...action, stateOverrides: {} }), { kind: "error", error: { code: "INVALID_ACTION" } });
  const create = { kind: "create", sender, blockHash, deadline: "1", limit: "5000000", name: "Basket", symbol: "B",
    metadataURI: "", salt: blockHash, assets: [child], amounts: ["1"],
    fees: { depositRate: 2000000, withdrawalRate: 2000000, accumulationBps: 5000 } };
  assert.ok(nestedActionSchema.safeParse(create).success);
  assert.ok(!nestedActionSchema.safeParse({ ...create, limit: "5000001" }).success);
  assert.ok(!nestedActionSchema.safeParse({ ...create, assets: Array.from({ length: 11 }, (_, i) => toBeHex(i + 1, 20)),
    amounts: Array(11).fill("1") }).success);
});

test("cancelled and timed out simulations fail closed before reading a position", async () => {
  const simulate = createSimulator({ ...config, factory: vault });
  assert.deepEqual(await simulate(action, AbortSignal.abort()), { kind: "error", error: { code: "CANCELLED" } });
  const timeout = AbortSignal.abort(new DOMException("deadline", "TimeoutError"));
  assert.deepEqual(await simulate(action, timeout), { kind: "error", error: { code: "TIMEOUT" } });
});

test("a mismatched head is rejected before any contract call", async t => {
  const simulate = createSimulator({ ...config, factory: vault });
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

/** Serves one fork at block 1. Each view call must be listed, and the trace answers for the call it receives. */
function serve(t: TestContext, answers: Record<string, unknown>, traceOf: (call: { to: string; data: string }) => unknown,
  hash: string = blockHash) {
  t.mock.method(globalThis, "fetch", async (_url: string, options: { body: string }) => {
    const { method, params } = JSON.parse(options.body);
    if (method === "eth_call") assert.deepEqual(params.slice(1), ["0x1"]);
    const result = method === "eth_chainId" ? "0x7a69" : method === "eth_getBlockByNumber" ? { number: "0x1", hash } :
      method === "eth_call" ? answer(answers, params[0].to, params[0].data) : traceOf(params[0]);
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
}
const wiring = (factory: string) => ({
  [`${factory} executionversion()`]: 5n, [`${factory} implementation()`]: implementation,
  [`${factory} settlementtoken()`]: usdc, [`${factory} executor()`]: executor,
});
const holdings = (factory: string) => ({
  [`${factory} isvault(${vault})`]: true, [`${factory} isvault(${usdc})`]: false, [`${factory} isvault(${child})`]: true,
  [`${child} nestingdepth()`]: 0n,
  [`${vault} constituents()`]: [usdc, child], [`${vault} previewredeem(100)`]: [90n, 0n], [`${vault} previewcash(100,false)`]: 10n,
  [`${usdc} balanceof(${sender})`]: 5n, [`${vault} balanceof(${sender})`]: 100n, [`${usdc} allowance(${sender},${vault})`]: 7n,
});

test("a redemption reads each contract at the pinned block and reports the proved quote", async t => {
  const factory = toBeHex(6, 20);
  const answers: Record<string, unknown> = { ...wiring(factory), ...holdings(factory) };
  serve(t, answers, () => redemption().trace);
  const simulate = createSimulator({ ...config, factory });
  const proof = await simulate(action);
  assert.equal(proof.kind, "ok", JSON.stringify(proof));
  const { target, funding, usdcBalance, shareBalance, allowance, parent } = proof.value;
  assert.deepEqual({ target, funding, usdcBalance, shareBalance, allowance, net: parent.net },
    { target: vault, funding: "shares", usdcBalance: "5", shareBalance: "100", allowance: "7", net: "98" });

  const wrongFactory = { kind: "error", error: { code: "WRONG_FACTORY" } };
  answers[`${factory} executionversion()`] = 4n;
  assert.deepEqual(await simulate(action), wrongFactory);
  answers[`${factory} executionversion()`] = 5n;
  answers[`${factory} isvault(${vault})`] = false;
  assert.deepEqual(await simulate(action), wrongFactory);
  answers[`${factory} isvault(${vault})`] = true;
  answers[`${child} nestingdepth()`] = 1n;
  assert.deepEqual(await simulate(action), { kind: "error", error: { code: "INVALID_ACTION" } });
});

test("a launch is encoded and proved with the terms of its version, and refused with those of the other", async t => {
  const factory = toBeHex(6, 20), fees = { depositRate: 2000000, withdrawalRate: 2000000, accumulationBps: 5000 };
  const terms = { kind: "create", sender, blockHash, deadline: "9999", limit: "1100000", name: "Basket", symbol: "B",
    metadataURI: "", salt: blockHash, assets: [usdc], amounts: ["980000"], fees } as const;
  const weights = [5000, 5000, 0, 0, 0] as const;
  const creation = { ...terms, maxQuote: terms.limit };
  const expected = factoryAbi.encodeFunctionData("createPortfolio", [creation]);
  const shares = 980000n * 10n ** 12n;
  const fee = { isDeposit: true, gross: 1000000, total: 20000, protocol: 5000, creator: 7500, basket: 7500 };
  const answers = { ...wiring(factory), [`${factory} predictvault(${sender},${blockHash})`]: vault,
    [`${factory} isvault(${usdc})`]: false, [`${usdc} balanceof(${sender})`]: 1100000n,
    [`${usdc} allowance(${sender},${factory})`]: 1100000n };
  serve(t, answers, ({ to, data: sent }) => {
    assert.deepEqual([to, sent], [factory, expected]);
    const initialize = { from: factory, to: vault, input: "0x01", gasUsed: "0x1" };
    const run = { ...initialize, type: "DELEGATECALL", from: vault, to: implementation,
      logs: [...charge(fee), event("Deposited", [sender, shares, 1000000, [980000]])] };
    return { type: "CALL", from: sender, to, input: sent, gasUsed: "0x2", output: toBeHex(vault, 32),
      logs: [event("PortfolioCreated", [sender, vault, vault, shares, 1000000], factoryAbi, factory)],
      calls: [{ ...initialize, type: "CALL", output: toBeHex(1000000, 32) + toBeHex(shares, 32).slice(2), calls: [run] }] };
  });
  const simulate = createSimulator({ ...config, factory });
  const proof = await simulate(terms);
  assert.equal(proof.kind, "ok", JSON.stringify(proof));
  const { calldataHash, funding, parent } = proof.value;
  assert.deepEqual({ calldataHash, funding, gross: parent.gross, net: parent.net, refund: parent.refund, basket: parent.basket },
    { calldataHash: keccak256(expected), funding: "approved", gross: "1000000", net: "980000", refund: "100000", basket: "7500" });
  assert.deepEqual(await simulate({ ...terms, weights }), { kind: "error", error: { code: "INVALID_ACTION" } });
});

test("the simulation endpoint serves an indexed plain vault on a local RPC and refuses other deployments", async t => {
  const factory = toBeHex(6, 20);
  const manifest = { schemaVersion: 1, issuanceModel: "clanker-vault", executionVersion: 5, routePolicyVersion: 1, chainId: 31337,
    settlementToken: usdc, deploymentBlock: basePin.blockNumber + 1, preview: toBeHex(7, 20),
    contracts: { factory, implementation, executor } };
  const directory = await mkdtemp(join(tmpdir(), "nested-simulation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "deployment.json");
  const pinned = { ...action, blockHash: basePin.blockHash };
  serve(t, { ...wiring(factory), ...holdings(factory) }, () => redemption().trace, basePin.blockHash);
  async function simulate(deployment: object, endpoint: string) {
    await writeFile(file, JSON.stringify(deployment));
    const handle = createNestedHandler(backendSettings({ RPC_URL: endpoint, FUSION_DEPLOYMENT_FILE: file }), basePin, silentLogger);
    return handle("simulate", pinned, AbortSignal.timeout(5000));
  }
  const local = "http://127.0.0.1:1";
  const reply = await simulate(manifest, local);
  assert.equal(reply.status, 200);
  assert.ok("kind" in reply.body && reply.body.kind === "ok", JSON.stringify(reply.body));
  const unavailable = { status: 503, body: { code: "UNAVAILABLE" } };
  assert.deepEqual(await simulate(manifest, "https://mainnet.base.org"), unavailable);
  assert.deepEqual(await simulate({ ...manifest, routePolicyVersion: undefined, preview: undefined }, local), unavailable);
  assert.deepEqual(await simulate({ ...manifest, executionVersion: 4 }, local), unavailable);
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
