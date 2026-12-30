import assert from "node:assert/strict";
import test from "node:test";
import { Interface, keccak256, ZeroAddress, type JsonRpcProvider } from "ethers";
import { testDouble } from "../../helpers/test-double.cts";
import { ax1, legacyMarkets, stockRegistry, v4Hook } from "../../../scripts/contracts/vault-base-markets.cts";
import { BASE_USDC } from "../../../packages/fusion-read/src/routeQuotes.ts";
import { VAULT_EXECUTION_ABI } from "../../../packages/fusion-read/src/vaultRoutes.ts";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import { checkIndexBasketEligibility } from "../../../frontend/src/fusion/index/basketEligibility.ts";
import { selectBasketAsset } from "../../../frontend/src/fusion/index/routeSelection.ts";
import { UnregisteredVaultAsset } from "../../../packages/fusion-read/src/vaultRoutes.ts";
import { IndexClient } from "../../../frontend/src/fusion/index/client.ts";
import { vaultGross } from "../../../frontend/src/fusion/index/feePolicy.ts";
import { asAddress } from "../../../frontend/src/fusion/live/units.ts";
import type { Address } from "../../../frontend/src/fusion/live/types.ts";
import { previewCode } from "../catalog/fixtures/vault.mts";

const address = (i: number) => asAddress("0x" + i.toString(16).padStart(40, "0"));
const block = { number: 120, hash: "0x" + "ab".repeat(32), timestamp: 100 };
const contracts = { factory: address(1), implementation: address(2), executor: address(3) };
const preview = address(4), previous = address(5), oldLeaf = address(6), parent = address(7);
const leaves = [address(8), address(9)];
const factory = new Interface(FEE_VAULT_FACTORY_ABI);
const vault = new Interface(FEE_VAULT_ABI);
const routes = new Interface(VAULT_EXECUTION_ABI);
const simulation = new Interface([
  "function simulate(bytes) returns(address,bytes32,uint256,uint256,uint256,uint256)",
  "error SaleFailed()", "error PurchaseFailed()", "error DepositFailed()",
]);
const deployed = new Interface([
  "function MAX_LAUNCH_USDC() view returns(uint256)", "function routePolicyVersion() view returns(uint256)",
  "function verifier() view returns(address)", "function factory() view returns(address)", "function funder() view returns(address)",
  "function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)",
]);
const legacy = legacyMarkets(BASE_USDC);
const deployment = { schemaVersion: 1, chainId: 31337, settlementToken: BASE_USDC, deploymentBlock: 10,
  executionVersion: 5, issuanceModel: "clanker-vault", contracts } as const;

function fixture() {
  let canonical = block.hash;
  const simulated: { token: string; amount: bigint }[] = [];
  const settings = { code: "0x01", failure: "", replace: false, cost: 1n, extra: 0n, wrongFactory: false };
  const provider = testDouble<JsonRpcProvider>({
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async () => ({ ...block, hash: canonical }),
    getCode: async (target: string, number: number) => {
      assert.equal(number, block.number);
      return target === preview ? previewCode() : settings.code;
    },
    async call({ to, data, blockTag, from }: { to: string; data: string; blockTag: number; from: string }) {
      assert.equal(blockTag, block.number);
      // What the deployment check reads: the policy, the launch cap and the funded preview.
      const wiring = deployed.parseTransaction({ data });
      if (wiring) {
        const values: Record<string, unknown> = { MAX_LAUNCH_USDC: 5_000_000n, routePolicyVersion: 1n, verifier: address(12),
          factory: contracts.factory, funder: address(13), balanceOf: 10_000_000n, allowance: 10_000_000n };
        return deployed.encodeFunctionResult(wiring.name, [values[wiring.name]]);
      }
      if (to === preview) {
        assert.equal(from, ZeroAddress);
        const [creation] = simulation.decodeFunctionData("simulate", data);
        const [config] = factory.decodeFunctionData("createPortfolio", creation);
        assert.equal(config.maxQuote, 5_000_000n);
        const amount: bigint = config.amounts[0];
        simulated.push({ token: config.assets[0], amount });
        if (settings.replace) canonical = "0x" + "cd".repeat(32);
        if (settings.failure) throw Object.assign(new Error("revert"), {
          code: "CALL_EXCEPTION", data: simulation.encodeErrorResult(settings.failure),
        });
        const paid = amount * settings.cost + settings.extra;
        return simulation.encodeFunctionResult("simulate", [contracts.factory, keccak256(creation),
          vaultGross(paid, config.fees.depositRate), paid * 10n ** 12n, paid / 2n, paid / 3n]);
      }
      const abi = to === contracts.executor ? routes : to === previous || to === contracts.factory ? factory : vault;
      const call = abi.parseTransaction({ data });
      if (!call) assert.fail(data);
      const token = call.args.length ? call.args[0] : undefined;
      const stock = stockRegistry.pools.find(row => asAddress(row.address) === token);
      const market = legacy.find(row => asAddress(row.asset) === token);
      const values: Record<string, unknown> = {
        issuanceModel: deployment.issuanceModel, executionVersion: 5n, settlementToken: BASE_USDC,
        implementation: settings.wrongFactory ? previous : contracts.implementation, executor: contracts.executor,
        isVault: to === previous ? token === oldLeaf : token === parent || leaves.includes(token),
        nestingDepth: to === parent ? 1n : 0n,
        assetKind: stock ? 1n : market ? 3n : 2n, stockPool: stock?.pool, legacyRoute: market?.route,
        clankerTickSpacing: 200n, hook: v4Hook,
      };
      return abi.encodeFunctionResult(call.name, [values[call.name]]);
    },
  });
  const client = new IndexClient({ ...deployment, routePolicyVersion: 1, preview,
    previousVaultDeployments: [{ ...deployment, contracts: { ...contracts, factory: previous } }] }, provider);
  client.ratio = async () => ({ numerator: 1n, denominator: 1n });
  client.cost = async (_token, _route, amount, at) => {
    assert.deepEqual(at, block);
    return settings.cost * amount;
  };
  const check = (token: Address, count = 1) => checkIndexBasketEligibility({ client, block, token, count, signal: new AbortController().signal });
  return { check, settings, simulated, client };
}

test("configured stock and Clanker paths must pass a pinned purchase, deposit and USDC sale", async () => {
  const { check, simulated } = fixture();
  assert.equal(stockRegistry.pools.length, 41);
  const tokens = [...stockRegistry.pools.map(row => row.address), ax1, ...legacy.map(row => row.asset)].map(asAddress);
  for (const token of tokens) assert.equal((await check(token)).status, "available", token);
  assert.deepEqual(simulated.map(row => row.token), tokens);
});

test("only current leaf shares reach a simulated parent purchase at the two-pick size", async () => {
  const { check, simulated, settings } = fixture();
  for (const token of [oldLeaf, parent]) assert.equal((await check(token, 2)).status, "unavailable");
  settings.cost = 2n;
  for (const leaf of leaves) assert.equal((await check(leaf, 2)).status, "available");
  assert.deepEqual(simulated.map(row => row.token), leaves);
  for (const row of simulated) assert.ok(row.amount > 1_000_000n && row.amount * 2n < 2_500_000n);
});

test("only a shared-pool leaf can rely on simulation alone and it must fit the spend cap", async () => {
  const { check, settings, simulated, client } = fixture();
  client.cost = async () => { throw Object.assign(new Error("Shared pool"), { code: "SHARED_LIQUIDITY" }); };
  assert.equal((await check(ax1)).status, "unavailable");
  assert.equal(simulated.length, 0);
  settings.extra = 3n;
  assert.equal((await check(leaves[0], 2)).status, "available");
  assert.equal(simulated.length, 2);
  assert.ok(vaultGross(simulated[1].amount + settings.extra, 2_000_000n) * 2n * 10_100n <= 5_000_000n * 10_000n);
  simulated.length = 0;
  settings.failure = "PurchaseFailed";
  assert.equal((await check(leaves[0])).status, "unavailable");
  assert.equal(simulated.length, 5);
  assert.ok(simulated.every((row, i) => !i || row.amount < simulated[i - 1].amount));
  client.cost = async () => { throw new Error("Missing price"); };
  assert.equal((await check(leaves[0])).status, "unavailable");
  assert.equal(simulated.length, 5);
});

test("missing code, deployment mismatch, dust, and non-WETH hops fail before simulation", async () => {
  const { check, settings, simulated, client } = fixture();
  settings.wrongFactory = true;
  assert.equal((await check(ax1)).status, "unavailable");
  settings.wrongFactory = false;
  settings.code = "0x";
  assert.equal((await check(ax1)).status, "unavailable");
  settings.code = "0x01";
  client.ratio = async () => ({ numerator: 1n, denominator: 10_000_000n });
  assert.equal((await check(ax1)).status, "unavailable");
  client.route = async () => ({ route: { kind: "v3", tokens: [BASE_USDC, address(11), ax1], fees: [500, 3000] },
    ratio: { numerator: 1n, denominator: 1n } });
  assert.equal((await check(ax1)).status, "unavailable");
  assert.deepEqual(simulated, []);
});

test("failed round trips are unavailable, replaced snapshots and RPC outages are retryable", async () => {
  const { check, settings } = fixture();
  for (const failure of ["PurchaseFailed", "DepositFailed", "SaleFailed"]) {
    settings.failure = failure;
    assert.equal((await check(ax1)).status, "unavailable");
  }
  settings.failure = "";
  settings.code = "malformed";
  assert.equal((await check(ax1)).status, "error");
  settings.code = "0x01";
  settings.replace = true;
  assert.equal((await check(ax1)).status, "error");
});

test("an over-limit simulated debit must pass another full round trip at the reduced size", async () => {
  const { check, settings, simulated } = fixture();
  settings.extra = 3n;
  assert.equal((await check(ax1)).status, "available");
  assert.equal(simulated.length, 2);
  const gross = (amount: bigint) => vaultGross(amount + settings.extra, 2_000_000n);
  assert.equal(gross(simulated[0].amount), 4_950_498n);
  assert.ok(gross(simulated[1].amount) * 10_100n <= 5_000_000n * 10_000n);
});

const candidate: Parameters<typeof selectBasketAsset>[1] = {
  identity: { chainId: 8453, address: ax1 },
  execution: { kind: "fork", chainId: 31337, sourceChainId: 8453, instanceId: "test",
    forkBlock: { number: "10", hash: block.hash } },
  provenance: ["clanker"], classification: "token",
};
const routeCheck = "/api/v1/assets/route-check";
const routeRegister = "/api/v1/assets/route-register";

test("repeated unregistered reads, other sources and a cancelled selection never register", async t => {
  const { client, check, simulated } = fixture();
  const sent: string[] = [];
  const controller = new AbortController();
  const input = { client, block, token: asAddress(ax1), count: 1, signal: controller.signal };
  let cancel = false;
  client.route = async () => { throw new UnregisteredVaultAsset(); };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push(url);
    assert.deepEqual(JSON.parse(String(init.body)), {
      chainId: 31337, factory: contracts.factory, executor: contracts.executor, token: input.token, readOnly: true,
    });
    if (cancel) controller.abort();
    return Response.json({ status: "registration_required" });
  });
  for (const status of await Promise.all([check(input.token), check(input.token)]))
    assert.deepEqual(status, { status: "registration_required" });
  const refused: Parameters<typeof selectBasketAsset>[1][] = [
    { ...candidate, classification: "stock-token" },
    { ...candidate, provenance: ["stocks", "clanker"] },
    { ...candidate, identity: { ...candidate.identity, address: address(9) } },
    { ...candidate, execution: { kind: "source-chain" } },
  ];
  for (const row of refused) assert.equal((await selectBasketAsset(input, row)).status, "unavailable");
  cancel = true;
  assert.notEqual((await selectBasketAsset(input, candidate)).status, "available");
  assert.deepEqual(sent, Array(7).fill(routeCheck));
  assert.deepEqual(simulated, []);
});

test("a single registration needs a canonical receipt block and a fresh funded round trip before review", async t => {
  const { client, settings, simulated } = fixture();
  const input = { client, block, token: asAddress(ax1), count: 1, signal: new AbortController().signal };
  const route = client.route.bind(client);
  const unregistered = async () => { throw new UnregisteredVaultAsset(); };
  const sent: string[] = [];
  let hash = "0x" + "00".repeat(32);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push(url);
    if (url === routeCheck) return Response.json({ status: "registration_required" });
    assert.deepEqual(JSON.parse(String(init.body)), {
      chainId: 31337, factory: contracts.factory, executor: contracts.executor, token: input.token,
    });
    client.route = route;
    return Response.json({ status: "ready", block: block.number, hash });
  });
  client.route = unregistered;
  assert.equal((await selectBasketAsset(input, candidate)).status, "error");
  assert.deepEqual(sent, [routeCheck, routeRegister]);
  assert.deepEqual(simulated, []);
  hash = block.hash;
  settings.failure = "SaleFailed";
  client.route = unregistered;
  assert.equal((await selectBasketAsset(input, candidate)).status, "unavailable");
  assert.equal(simulated.length, 1);
  settings.failure = "";
  assert.equal((await selectBasketAsset(input, candidate)).status, "available");
  assert.equal(simulated.length, 2);
  assert.deepEqual(sent, [routeCheck, routeRegister, routeCheck, routeRegister]);
});
