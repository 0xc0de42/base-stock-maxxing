/** Offline guard regressions. These tests never connect to an application or a chain. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Interface, ZeroAddress, getAddress, id, keccak256 } from "ethers";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { executionFlows, swapFlows } from "../helpers/preset-swaps.mts";
import { checkConfig, endpoint as presetEndpoint } from "../helpers/preset-fork.mts";
import { STRATEGY_FACTORY_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { feeOracle } from "../../scripts/contracts/strategy-fork-oracle.cts";
import { strategyPin } from "../../scripts/contracts/strategy-fork.cts";
import { testDouble } from "../helpers/test-double.cts";
import { cap, endpoint, environment, origin, rate, routeThresholds, weights, type Fork } from "../helpers/v6-fork.mts";
import { broadcast, exclusive, inspectExisting, receiptOf } from "../helpers/v6-journal.mts";
import { creation } from "../helpers/v6-wallet.mts";

const temp = (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "fusion-v6-browser-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

test("browser writes require disposable mode and the dedicated loopback pair", t => {
  const file = temp(t) + "/pin.json";
  exclusive(file, strategyPin);
  const env = { DISPOSABLE_VAULT_FORK: "1", RPC_URL: endpoint, FUSION_BASE_FORK_FILE: file };
  assert.deepEqual(environment(env), { kind: "ok", value: strategyPin });
  for (const change of [
    { DISPOSABLE_VAULT_FORK: "0" }, { FUSION_BASE_FORK_FILE: "" }, { FRONTEND_URL: "http://127.0.0.1:3000" },
    { RPC_URL: "http://127.0.0.1:8545" }, { RPC_URL: "http://127.0.0.1:18545" },
    { RPC_URL: "https://example.org" }, { RPC_URL: endpoint + "/rpc" },
  ]) assert.equal(environment({ ...env, ...change }).kind, "error");
});

const [from, to, asset] = [1, 2, 3].map(i => getAddress("0x" + String(i).repeat(40)));

test("preflight checks all reserved route addresses and thresholds on a decoded factory response", () => {
  const abi = new Interface(STRATEGY_FACTORY_ABI);
  const empty = [ZeroAddress, ZeroAddress, ZeroAddress];
  const decode = (reserved: string[], thresholds = [100n, 0n, 0n]) => {
    const data = abi.encodeFunctionResult("routeConfig", [[from, to, asset, reserved, thresholds, [1n, 0n, 0n], [0n, 0n]]]);
    return abi.decodeFunctionResult("routeConfig", data)[0];
  };
  const routes = decode(empty);
  assert.deepEqual(routeThresholds(routes, from, to), [100n, 0n, 0n]);
  assert.throws(() => routeThresholds(routes, to, from));
  assert.throws(() => routeThresholds(routes, from, asset));
  for (const i of empty.keys()) {
    const reserved = empty.map((value, index) => index === i ? asset : value);
    const changed = decode(reserved);
    assert.throws(() => routeThresholds(changed, from, to));
  }
  for (const thresholds of [[0n, 0n, 0n], [100n, 1n, 0n], [100n, 0n, 1n]]) {
    const changed = decode(empty, thresholds);
    assert.throws(() => routeThresholds(changed, from, to));
  }
});

test("a changed block or wallet nonce stops before the first transaction", async t => {
  const directory = temp(t);
  const head = { number: 12, hash: id("current") };
  const fork = testDouble<Fork>({ head: async () => head, rpc: { getTransactionCount: async () => 3 } });
  const send = (hash: string, nonceHint: number) => broadcast(fork, directory, "parent-approval",
    { from, to, data: "0x" }, { block: { hash }, nonceHint });
  await assert.rejects(send(id("old"), 3), /STALE_WALLET_REQUEST/);
  await assert.rejects(send(head.hash, 2), /WALLET_NONCE_CHANGED/);
});

test("L4 binds all five weights, all three quantities, the launch cap and local identity", () => {
  const abi = new Interface(STRATEGY_FACTORY_ABI);
  const config = {
    name: "Mixed", symbol: "MIX", metadataURI: origin.origin + "/api/identity/" + "a".repeat(64), salt: id("salt"),
    assets: [from, to, asset], amounts: [15n, 3n, 50n], maxQuote: cap, deadline: 5000n,
    fees: { depositRate: rate, withdrawalRate: rate, accumulationBps: 4000 },
  };
  const gross = 4_900_000n, fee = feeOracle(gross, rate, weights.parent);
  const review = {
    kind: "parent" as const, name: config.name, symbol: config.symbol, gross, fee, rate, weights: weights.parent,
    childFee: 50n, bound: cap, shares: (gross - fee.totalFee) * 10n ** 12n,
    rows: config.assets.map((token, i) => ({ token, amount: config.amounts[i] })),
  };
  const encode = (patch: Partial<typeof config>, tuple: readonly bigint[] = weights.parent) =>
    abi.encodeFunctionData("createPortfolio", [{ ...config, ...patch }, tuple]);
  assert.equal(creation(encode({}), review).salt, config.salt);
  const metadataURI = "data:application/json," + encodeURIComponent(JSON.stringify({
    name: config.name, symbol: config.symbol, description: "",
  }));
  const inline = { ...review, inline: true };
  assert.equal(creation(encode({ metadataURI }), inline).uri, metadataURI);
  assert.throws(() => creation(encode({ metadataURI: metadataURI + "extra" }), inline));
  assert.throws(() => creation(encode({}), inline));
  assert.throws(() => creation(encode({ metadataURI }), review));
  for (const invalid of [encode({}, [4000n, 2000n, 1000n, 1500n, 1500n]),
    encode({ amounts: [15n, 4n, 50n] }), encode({ assets: [from, to, from] }),
    encode({ maxQuote: cap + 1n }), encode({ metadataURI: "http://127.0.0.1:3000/api/identity/" + "a".repeat(64) }),
    encode({}) + "00"]) assert.throws(() => creation(invalid, review));
});

test("an ambiguous send is claimed once and can only be inspected against its original nonce and canonical block", async t => {
  const directory = temp(t);
  const instance = id("instance"), before = { number: 10, hash: id("before") };
  const tx = { from, to, hash: id("tx"), value: 0n, nonce: 7, chainId: 31337n, data: "0x1234", blockHash: id("mined") };
  const receipt = { from, to, hash: tx.hash, status: 1, blockHash: tx.blockHash, blockNumber: 11 };
  const claim = directory + "/parent-approval-intent.json";
  const intent = { instance, from, to, before, nonce: tx.nonce, dataHash: keccak256(tx.data) };
  exclusive(claim, intent);
  assert.throws(() => exclusive(claim, { ...intent, nonce: 8 }), { code: "EEXIST" });
  const block = { number: 11, hash: tx.blockHash, prefetchedTransactions: [tx], transactions: [tx.hash] };
  const fork = testDouble<Fork>({ identity: { instance }, head: async () => block, rpc: {
    getBlockNumber: async () => block.number, getBlock: async (n: number) => n === 10 ? before : block,
    getTransaction: async () => tx, getTransactionReceipt: async () => receipt,
  } });
  const read = () => receiptOf(fork, directory, "parent-approval", true);
  assert.equal((await read()).receipt.hash, tx.hash);
  await assert.rejects(inspectExisting(fork, directory), /INCOMPLETE_RUN_NO_RESUBMISSION/);
  tx.data = "0x4321";
  await assert.rejects(read());
  tx.data = "0x1234";
  block.hash = id("replaced");
  await assert.rejects(read());
});

test("the populated wallet guard rejects another deployment or RPC before approval", () => {
  const manifest = parseIndexDeployment({
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 6,
    routePolicyVersion: 1, settlementToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", preview: getAddress("0x" + "4".repeat(40)),
    routeConfigHash: id("config"), deploymentBlock: 10, contracts: {
      factory: from, executor: to, implementation: getAddress("0x" + "5".repeat(40)),
    },
  });
  assert.equal(manifest.executionVersion, 6);
  const config = { configured: true, localWalletRpc: presetEndpoint, manifest };
  checkConfig(config, manifest);
  for (const field of ["factory", "executor"]) {
    const contracts = { ...manifest.contracts, [field]: getAddress("0x" + "6".repeat(40)) };
    assert.throws(() => checkConfig({ ...config, manifest: { ...manifest, contracts } }, manifest), /DEPLOYMENT_MISMATCH/);
  }
  assert.throws(() => checkConfig({ ...config, localWalletRpc: endpoint }, manifest));
});

test("AX1 economics use actual token transfers and reject missing or duplicate swaps", () => {
  const abi = new Interface([
    "event Transfer(address indexed from,address indexed to,uint256 value)",
    "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
  ]);
  const pool = getAddress("0x" + "4".repeat(40));
  const log = (address: string, index: number, name: string, values: unknown[]) =>
    ({ address, index, ...abi.encodeEventLog(name, values) });
  const swap = log(pool, 0, "Swap", [id("test pool"), from, 100n, -200n, 2n ** 96n, 1000n, 0, 500]);
  const transfers = [log(asset, 1, "Transfer", [from, pool, 203n]), log(to, 2, "Transfer", [pool, from, 100n])];
  const result = swapFlows({ logs: [swap, ...transfers] }, asset, true);
  assert.equal(result.total, 203n);
  assert.equal(result.legs[0].adjustment, 3n);
  assert.throws(() => swapFlows({ logs: transfers }, asset, true));
  assert.throws(() => swapFlows({ logs: [swap, swap, ...transfers] }, asset, true));
  assert.throws(() => swapFlows({ logs: [swap, transfers[0]] }, asset, true));
});

test("a reused V4 manager nets WETH within each execution and preserves the owning vault", () => {
  const abi = new Interface([
    "event Transfer(address indexed from,address indexed to,uint256 value)",
    "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
  ]);
  const [manager, executor, usdc] = [5, 6, 7].map(i => getAddress("0x" + String(i).repeat(40)));
  const order = [{ vault: from, token: asset, amount: 10n }, { vault: to, token: asset, amount: 11n }];
  const logs = order.flatMap(({ vault, amount }, i) => {
    const event = (address: string, offset: number, name: string, values: unknown[]) =>
      ({ address, index: i * 6 + offset, ...abi.encodeEventLog(name, values) });
    return [
      event(usdc, 0, "Transfer", [vault, executor, 100n]),
      event(manager, 1, "Swap", [id("asset"), executor, amount, -20n, 2n ** 96n, 1000n, 0, 500]),
      event(manager, 2, "Swap", [id("bridge"), executor, 20n, -30n, 2n ** 96n, 1000n, 0, 500]),
      event(usdc, 3, "Transfer", [executor, manager, 30n]),
      event(asset, 4, "Transfer", [manager, vault, amount]),
      event(usdc, 5, "Transfer", [executor, vault, 70n]),
    ];
  });
  const result = executionFlows({ logs }, usdc, executor, true, order);
  assert.equal(result.total, 60n);
  assert.deepEqual(result.legs.map(l => [l.vault, l.hops[1].index]), [[from, 2], [to, 8]]);
  assert.throws(() => executionFlows({ logs }, usdc, executor, true, [...order].reverse()));
  for (const missing of [1, 2, 3, 4, 5]) {
    assert.throws(() => executionFlows({ logs: logs.filter(l => l.index !== missing) }, usdc, executor, true, order));
  }
});
