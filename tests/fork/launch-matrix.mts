import { requiredEnv } from "../../scripts/lib/values.cts";
/**
 * node --import ./scripts/register.mjs tests/fork/launch-matrix.mts [--execute [QATST QAPAIR QASTOCK QATEN]]
 * Read-only by default. --execute buys four new portfolios using QA wallet #11.
 * Keep stdout as JSON Lines evidence. Never retry a submitted launch automatically.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Contract, Interface, JsonRpcProvider, type TransactionReceipt } from "ethers";
import { baseFork } from "../../packages/fusion-read/src/baseFork.js";
const fork = baseFork();
import stocks from "../../backend/src/catalog/cstockPools.json" with { type: "json" };
import { checkIndexBasketEligibility } from "../../frontend/src/fusion/index/basketEligibility.js";
import { IndexClient } from "../../frontend/src/fusion/index/client.js";
import { VAULT_FEE_DEFAULTS, VAULT_FIRST_PURCHASE, vaultFeeInput, type VaultFeeForm } from "../../frontend/src/fusion/index/vaultFees.js";
import type { IndexQuote } from "../../frontend/src/fusion/index/types.js";
import type { Address } from "../../frontend/src/fusion/live/types.js";
import { FEE_VAULT_ABI, FEE_VAULT_FACTORY_ABI, INDEX_ERC20_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { VAULT_EXECUTION_ABI } from "../../packages/fusion-read/src/vaultRoutes.js";
import { addressValue, arrayValue, bigintValue, recordValue, stringValue } from "../helpers/assert-values.cts";

// Only this copied Compose project and public demo account #11 are authorized.
const project = "fusion-demo-indexed-launchqa";
const endpoint = "http://127.0.0.1:18566";
const origin = "http://127.0.0.1:13021";
assert.equal(new URL(requiredEnv("RPC_URL")).href, endpoint + "/");
assert.equal(new URL(process.env.FRONTEND_URL ?? origin).href, origin + "/");
const account = addressValue("0x71bE63f3384f5fb98995898A86B02Fb2426c5788");
const execute = process.argv[2] === "--execute";
const selected = new Set(process.argv.slice(3));
assert.equal(selected.size, process.argv.slice(3).length, "Repeated scenario");
if (!execute) assert.equal(process.argv.length, 2);
const options = { cacheTimeout: -1, batchStallTime: 1, pollingInterval: 100 };
const wallet = new JsonRpcProvider(endpoint, 31337, options);
const app = new JsonRpcProvider(origin + "/api/rpc", 31337, options);
const factoryAbi = new Interface(FEE_VAULT_FACTORY_ABI);
const vaultAbi = new Interface([...FEE_VAULT_ABI, "function collateralBalance(address) view returns(uint256)"]);
const cash = new Contract(fork.settlementToken, INDEX_ERC20_ABI, wallet);

function report(step: string, data: object) {
  console.log(JSON.stringify({ step, ...data }, (_, v: unknown) => typeof v === "bigint" ? v.toString() : v));
}

function checkProject() {
  const ports = execFileSync("docker", ["ps", "--filter", "label=com.docker.compose.project=" + project,
    "--filter", "label=com.docker.compose.service=anvil", "--format", "{{.Ports}}"], { encoding: "utf8" });
  for (const url of [endpoint, origin]) assert(ports.includes(new URL(url).host + "->"), "Expected isolated QA port " + url);
}

async function connect() {
  checkProject();
  const response = await fetch(origin + "/api/config", { redirect: "error", signal: AbortSignal.timeout(10_000) });
  assert(response.ok);
  const config = recordValue(await response.json());
  assert.equal(config.configured, true);
  assert.equal(config.localWalletRpc, endpoint);
  const manifest = parseIndexDeployment(config.indexDeployment ?? config.manifest);
  assert.equal(manifest.executionVersion, 5);
  assert.equal(manifest.routePolicyVersion, 1);
  assert.equal(manifest.chainId, 31337);
  assert.equal(manifest.settlementToken, addressValue(fork.settlementToken));
  assert(manifest.preview);
  for (const rpc of [wallet, app]) assert.equal((await rpc.getNetwork()).chainId, 31337n);
  const info = recordValue(await wallet.send("anvil_nodeInfo", []));
  assert.equal(Number(recordValue(info.forkConfig).forkBlockNumber), fork.blockNumber);
  assert.equal((await wallet.getBlock(fork.blockNumber))?.hash, fork.blockHash);
  assert.equal(addressValue(arrayValue(await wallet.send("eth_accounts", []))[11]), account);
  const client = new IndexClient(manifest, app);
  const block = await client.block();
  assert.equal((await wallet.getBlock(block.number))?.hash, block.hash);
  await client.validate(block);
  const preview = new Contract(manifest.preview, ["function factory() view returns(address)"], wallet);
  assert.equal(await preview.factory(), manifest.contracts.factory);
  assert(await wallet.getBalance(account) > 0n);
  const balance = bigintValue(await cash.balanceOf(account));
  assert(balance >= 20_000_000n, "Four launches require 20 USDC");
  report("connected", { project, origin, endpoint, account, block, balance, execute, contracts: manifest.contracts,
    preview: manifest.preview, revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() });
  return client;
}

// Symbols identify fixtures only after checking their creation logs and current factory membership.
async function findLeaves(client: IndexClient) {
  const { contracts, deploymentBlock } = client.manifest;
  const block = await client.block();
  const registry = new Contract(contracts.factory, factoryAbi, wallet);
  const event = factoryAbi.getEvent("PortfolioCreated");
  assert(event);
  const logs = await wallet.getLogs({ address: contracts.factory, topics: [event.topicHash],
    fromBlock: deploymentBlock, toBlock: block.number });
  const leaves = new Map<string, Address>();
  const at = { blockTag: block.number };
  for (const log of logs) {
    const address = addressValue(factoryAbi.decodeEventLog(event, log.data, log.topics).vault);
    const vault = new Contract(address, vaultAbi, wallet);
    const symbol = stringValue(await vault.symbol(at));
    if (symbol !== "TST" && symbol !== "BTRIO") continue;
    if (await vault.nestingDepth(at) !== 0n || await vault.closed(at)) continue;
    assert.equal(await registry.isVault(address, at), true);
    assert.equal(await vault.factory(at), contracts.factory);
    assert.equal(await vault.funded(at), true);
    assert(!leaves.has(symbol), "Ambiguous active leaf " + symbol);
    leaves.set(symbol, address);
  }
  await client.unchanged(block);
  const tst = leaves.get("TST"), btrio = leaves.get("BTRIO");
  report("leaves", { block, tst, btrio });
  assert(tst && btrio, "Expected current-factory TST and BTRIO leaves");
  // Use BTRIO's registered Clanker assets directly in the mixed, non-nested basket.
  const trio = new Contract(btrio, vaultAbi, wallet);
  const executor = new Contract(contracts.executor, VAULT_EXECUTION_ABI, wallet);
  const assets = arrayValue(await trio.constituents(at)).map(addressValue);
  assert.equal(assets.length, 3);
  const clankers = [];
  for (const address of assets) {
    assert.equal(await executor.assetKind(address, at), 3n, "Expected a registered Clanker route");
    clankers.push(await client.token(address, block));
  }
  await client.unchanged(block);
  return { tst, btrio, clankers };
}

async function eligible(client: IndexClient, assets: { symbol: string; address: string }[], count: number) {
  const block = await client.block();
  const failures: string[] = [];
  for (const { address, symbol } of assets) {
    const result = await checkIndexBasketEligibility({ client, block, token: addressValue(address), count, signal: AbortSignal.timeout(50_000) });
    report("eligibility", { symbol, address, block: block.number, count, ...result });
    if (result.status !== "available") failures.push(symbol);
  }
  await client.unchanged(block);
  assert.deepEqual(failures, [], "Ineligible fixtures");
}

function depositFee(receipt: TransactionReceipt, vault: Address, holder: Address) {
  const event = vaultAbi.getEvent("FeeCharged");
  assert(event);
  const logs = receipt.logs.filter(log => log.address === vault && log.topics[0] === event.topicHash);
  assert.equal(logs.length, 1);
  const fee = vaultAbi.decodeEventLog(event, logs[0].data, logs[0].topics);
  assert.equal(fee.holder, holder);
  assert.equal(fee.isDeposit, true);
  return { gross: bigintValue(fee.gross), total: bigintValue(fee.totalFee), protocol: bigintValue(fee.protocolFee),
    creator: bigintValue(fee.creatorFee), accumulation: bigintValue(fee.accumulationFee) };
}

async function verifyPurchase(quote: IndexQuote, receipt: TransactionReceipt, before: bigint, accumulationBps: bigint) {
  const address = quote.predictedVault;
  assert(address && quote.fees);
  assert.equal(receipt.status, 1);
  assert.equal(receipt.from, account);
  assert.equal(receipt.to, quote.to);
  assert.equal((await wallet.getBlock(receipt.blockNumber))?.hash, receipt.blockHash);
  assert.equal((await wallet.getTransaction(receipt.hash))?.data, quote.data);
  const at = { blockTag: receipt.blockNumber };
  const vault = new Contract(address, vaultAbi, wallet);
  const spent = before - bigintValue(await cash.balanceOf(account, at));
  const shares = bigintValue(await vault.balanceOf(account, at));
  const fee = depositFee(receipt, address, account);
  const children = quote.rows.filter(row => row.route.kind === "index").map(row => ({
    address: row.token.address, fee: depositFee(receipt, row.token.address, address),
  }));
  const childTotal = children.reduce((sum, child) => sum + child.fee.total, 0n);
  report("mined", { address, hash: receipt.hash, block: receipt.blockNumber, blockHash: receipt.blockHash,
    status: receipt.status, gasUsed: receipt.gasUsed, spent, shares, fee, children });
  assert.equal(spent, quote.fees.gross);
  assert(spent > 0n && spent * 10_100n <= 5_000_000n * 10_000n);
  assert.equal(shares, quote.shares);
  assert.equal(shares, (spent - fee.total) * 10n ** 12n);
  assert.equal(await vault.totalSupply(at), shares);
  assert.deepEqual(fee, quote.fees);
  assert.equal(fee.total, (spent * 2n + 99n) / 100n);
  assert.equal(fee.protocol, fee.total / 4n);
  assert.equal(fee.creator, (fee.total - fee.protocol) * (10_000n - accumulationBps) / 10_000n);
  assert.equal(fee.accumulation, fee.total - fee.protocol - fee.creator);
  assert.equal((await vault.fees(at)).accumulationBps, accumulationBps);
  assert.equal(await cash.balanceOf(address, at), fee.accumulation);
  assert.equal(await vault.cashBalance(at), fee.accumulation);
  const registry = new Contract(quote.to, ["function protocolRecipient() view returns(address)"], wallet);
  const protocol = addressValue(await registry.protocolRecipient(at));
  const escrow = new Contract(addressValue(await vault.feeEscrow(at)), ["function owed(address,address) view returns(uint256)"], wallet);
  assert.equal(await escrow.owed(protocol, fork.settlementToken, at), fee.protocol);
  assert.equal(await escrow.owed(account, fork.settlementToken, at), fee.creator);
  assert.equal(await cash.balanceOf(escrow, at), fee.creator + fee.protocol);
  assert.equal(await vault.nestingDepth(at), children.length ? 1n : 0n);
  if (children.length) {
    assert(quote.nestedFees && childTotal > 0n);
    assert.equal(quote.nestedFees.childTotal, childTotal);
    assert.equal(quote.nestedFees.combinedTotal, fee.total + childTotal);
    assert.equal(children.reduce((sum, child) => sum + child.fee.gross, 0n), quote.estimatedUsdc);
  } else assert.equal(quote.nestedFees, undefined);
  for (const { token, amount } of quote.rows) {
    const asset = new Contract(token.address, INDEX_ERC20_ABI, wallet);
    assert.equal(await asset.balanceOf(address, at), amount, token.symbol);
    assert.equal(await vault.collateralBalance(token.address, at), amount, token.symbol);
  }
}

interface Scenario {
  symbol: string;
  assets: string[];
  feeMix: VaultFeeForm["feeMix"];
  accumulationBps: bigint;
  nested: boolean;
}

async function launch(client: IndexClient, scenario: Scenario) {
  const { symbol, assets, feeMix, accumulationBps, nested } = scenario;
  const fees = vaultFeeInput({ ...VAULT_FEE_DEFAULTS, feeMix });
  assert.equal(fees.kind, "ok");
  assert.equal(fees.value.accumulationPercent, String(accumulationBps / 100n));
  const picks = assets.map(address => ({ address, weight: String(100 / assets.length) }));
  report("prepare", { symbol, picks, feeMix });
  const quote = await client.prepareCreate(account, {
    name: "QA " + symbol, symbol, description: "", ...VAULT_FIRST_PURCHASE, picks, fees: fees.value,
  });
  const { predictedVault, rows, binding, maxUsdc } = quote;
  assert(predictedVault && quote.fees);
  report("review", { symbol, predictedVault, block: binding.block, fingerprint: quote.fingerprint,
    maxUsdc, shares: quote.shares, fees: quote.fees, nestedFees: quote.nestedFees,
    rows: rows.map(({ token, route, amount }) => ({ token: token.address, symbol: token.symbol, route: route.kind, amount })) });
  assert.equal(maxUsdc, 5_000_000n);
  assert(quote.fees.gross > 0n && quote.fees.gross * 10_100n <= maxUsdc * 10_000n);
  assert.equal(rows.length, assets.length);
  assert.deepEqual(new Set(rows.map(row => row.token.address)), new Set(assets.map(addressValue)));
  assert(rows.every(row => row.amount > 0n && (row.route.kind === "index") === nested));
  assert.equal(Boolean(quote.nestedFees), nested);
  if (!execute) return;
  checkProject();
  const signer = await wallet.getSigner(account);
  const before = bigintValue(await cash.balanceOf(account));
  const evidence = await client.executeLaunch(quote, signer, message => report("progress", { symbol, message }), () => true);
  assert.equal(evidence.vault, predictedVault);
  assert.equal(evidence.share, predictedVault);
  const receipt = await wallet.getTransactionReceipt(evidence.hash);
  assert(receipt);
  await verifyPurchase(quote, receipt, before, accumulationBps);
  if (nested) {
    const result = await checkIndexBasketEligibility({ client, block: await client.block(), token: predictedVault, count: 1, signal: AbortSignal.timeout(10_000) });
    assert.equal(result.status, "unavailable");
    assert.match(result.reason, /leaf/i);
  }
  report("verified", { symbol, address: predictedVault, hash: receipt.hash });
}

async function run() {
  const client = await connect();
  const { pools } = stocks;
  assert.equal(new Set(pools.map(pool => addressValue(pool.address))).size, 14);
  const { tst, btrio, clankers } = await findLeaves(client);
  if (!selected.size) {
    await eligible(client, pools, 1);
    await eligible(client, clankers, 10);
    await eligible(client, [{ symbol: "TST", address: tst }], 1);
    await eligible(client, [{ symbol: "TST", address: tst }, { symbol: "BTRIO", address: btrio }], 2);
  }
  const mixed = [...pools.slice(0, 7), ...clankers].map(asset => asset.address);
  assert.equal(mixed.length, 10);
  const cases: Scenario[] = [
    { symbol: "QATST", assets: [tst], feeMix: VAULT_FEE_DEFAULTS.feeMix, accumulationBps: 7000n, nested: true },
    { symbol: "QAPAIR", assets: [tst, btrio], nested: true, accumulationBps: 6000n,
      feeMix: [{ id: "acc", bps: 6000 }, { id: "creator", bps: 1000 }, { id: "avantis", bps: 3000 }] },
    { symbol: "QASTOCK", assets: [pools[0].address], nested: false, accumulationBps: 0n, feeMix: [{ id: "creator", bps: 10000 }] },
    { symbol: "QATEN", assets: mixed, nested: false, accumulationBps: 10000n, feeMix: [{ id: "acc", bps: 10000 }] },
  ];
  // After inspecting a failed run, an operator can explicitly select remaining
  // purchases. Each still goes through full review and simulation on this head.
  const scenarios = selected.size ? cases.filter(item => selected.has(item.symbol)) : cases;
  if (selected.size) assert.equal(scenarios.length, selected.size, "Unknown scenario");
  for (const scenario of scenarios) await launch(client, scenario);
  report("complete", { verifiedPurchases: execute ? scenarios.length : 0, execute });
}

try {
  await run();
} finally {
  wallet.destroy();
  app.destroy();
}
