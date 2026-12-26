import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Contract, JsonRpcProvider, ZeroAddress, getAddress, keccak256 } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { baseFork, type BasePin } from "../../packages/fusion-read/src/baseFork.js";
import { INDEX_ERC20_ABI, STRATEGY_FACTORY_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { verifyStrategyWiring } from "../../packages/fusion-read/src/strategyWiring.js";
import { VAULT_EXECUTION_ABI } from "../../packages/fusion-read/src/vaultRoutes.js";
import { address, hash, instanceId } from "../../scripts/contracts/strategy-journal.mts";
import { addressValue, arrayValue, bigintValue, recordValue, stringValue } from "./assert-values.cts";

export const root = "test-results/v6-browser";
export const origin = new URL("http://127.0.0.1:3100");
export const endpoint = "http://127.0.0.1:18546";
export const cap = 5_000_000n;
export const rate = 2_000_000n;
export const weights = {
  // Basket, creator, Avantis, then two reserved legacy slots that must stay zero.
  parent: [4000n, 1000n, 5000n, 0n, 0n],
  control: [4000n, 6000n, 0n, 0n, 0n],
} as const;

const fixtureSchema = z.object({ leaf: address, stock: address, clanker: address, operator: address, guardian: address,
  instance: hash.optional(), instanceId: hash.optional() });

export function environment(env: NodeJS.ProcessEnv): Result<BasePin, "DISPOSABLE_V6_REQUIRED" | "INVALID_BASE_PIN"> {
  if (env.DISPOSABLE_VAULT_FORK !== "1" || env.RPC_URL !== endpoint || !env.FUSION_BASE_FORK_FILE ||
    (env.FRONTEND_URL !== undefined && ![origin.origin, origin.href].includes(env.FRONTEND_URL)))
    return err("DISPOSABLE_V6_REQUIRED");
  try {
    const { blockNumber, blockHash } = baseFork(env.FUSION_BASE_FORK_FILE);
    return ok({ chainId: 8453, blockNumber, blockHash });
  } catch { return err("INVALID_BASE_PIN"); }
}

export function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

async function canonical(rpc: JsonRpcProvider, app: JsonRpcProvider, tag: number | "latest") {
  const block = await rpc.getBlock(tag);
  assert(block?.hash);
  assert.equal((await app.getBlock(block.number))?.hash, block.hash, "V6 application and wallet blocks differ");
  return { number: block.number, hash: block.hash, timestamp: block.timestamp };
}

export function routeThresholds(value: unknown, operator: string, guardian: string): bigint[] {
  const routes = arrayValue(value);
  assert.equal(routes[0], operator);
  assert.equal(routes[1], guardian);
  // Only Avantis is configurable. Reserved legacy route slots stay zero.
  assert.deepEqual(arrayValue(routes[3]).map(addressValue), [ZeroAddress, ZeroAddress, ZeroAddress]);
  const thresholds = arrayValue(routes[4]).map(bigintValue);
  assert(thresholds[0] > 0n && thresholds[1] === 0n && thresholds[2] === 0n);
  return thresholds;
}

export async function preflight(rpc: JsonRpcProvider, app: JsonRpcProvider, pin: BasePin) {
  const raw = recordValue(readJson(root + "/manifest.json"));
  const manifest = parseIndexDeployment(raw);
  assert.equal(manifest.executionVersion, 6);
  assert.equal(manifest.chainId, 31337);
  assert.equal(manifest.routePolicyVersion, 1);
  assert(manifest.deploymentBlock > pin.blockNumber);
  const { contracts, settlementToken: usdc } = manifest;
  const fixture = fixtureSchema.parse(readJson(root + "/fixture.json"));
  const { leaf, stock, clanker, operator, guardian } = fixture;
  const id = await instanceId(rpc);
  assert.equal(id.kind, "some");
  const instance = id.value;
  for (const value of [raw.instance, fixture.instance, fixture.instanceId])
    if (value !== undefined) assert.equal(value, instance);
  if (existsSync(root + "/funding.json")) assert.equal(recordValue(readJson(root + "/funding.json")).instance, instance);
  if (raw.fork !== undefined) assert.deepEqual(raw.fork, pin);
  const node = recordValue(await rpc.send("anvil_nodeInfo", []));
  assert.equal(Number(recordValue(node.forkConfig).forkBlockNumber), pin.blockNumber);
  assert.equal((await canonical(rpc, app, pin.blockNumber)).hash, pin.blockHash);
  const deployment = await canonical(rpc, app, manifest.deploymentBlock);

  // Recheck both providers before *each* signature. Another 31337 chain can
  // have the same deployment addresses and even the same upstream Base pin.
  async function head() {
    const response = await fetch(new URL("/api/config", origin), { redirect: "error", signal: AbortSignal.timeout(15_000) });
    assert(response.ok);
    const config = recordValue(await response.json());
    assert.equal(config.configured, true);
    assert.equal(config.localWalletRpc, endpoint);
    assert.deepEqual(parseIndexDeployment(config.indexDeployment ?? config.manifest), manifest);
    assert.equal((await rpc.getNetwork()).chainId, 31337n);
    assert.equal((await app.getNetwork()).chainId, 31337n);
    assert.deepEqual(await instanceId(rpc), id);
    assert.deepEqual(await canonical(rpc, app, deployment.number), deployment);
    return canonical(rpc, app, "latest");
  }

  const start = await head();
  await verifyStrategyWiring(rpc, manifest, start.number);
  assert.equal(await rpc.getCode(contracts.factory, deployment.number - 1), "0x");
  assert.equal(await rpc.getCode(contracts.factory, deployment.number), await rpc.getCode(contracts.factory, start.number));
  const [creator, buyer] = arrayValue(await rpc.send("eth_accounts", [])).slice(0, 2).map(addressValue);
  assert(creator && buyer);
  const factory = new Contract(contracts.factory, STRATEGY_FACTORY_ABI, rpc);
  const cash = new Contract(usdc, INDEX_ERC20_ABI, rpc);
  const executor = new Contract(contracts.executor, VAULT_EXECUTION_ABI, rpc);
  const preview = new Contract(manifest.preview, ["function funder() view returns(address)"], rpc);
  const at = { blockTag: start.number };
  const protocol = addressValue(await factory.protocolRecipient(at));
  const funder = addressValue(await preview.funder(at));
  assert.equal(new Set([creator, buyer, operator, guardian, funder, ZeroAddress]).size, 6);
  assert(![creator, buyer, ZeroAddress].includes(protocol));
  assert.equal(new Set([leaf, stock, clanker, usdc, ZeroAddress]).size, 5);
  assert.equal(await executor.assetKind(stock, at), 1n);
  assert([2n, 3n].includes(bigintValue(await executor.assetKind(clanker, at))));
  const child = new Contract(leaf, STRATEGY_VAULT_ABI, rpc);
  assert.equal(await factory.isVault(leaf, at), true);
  assert.equal(await child.factory(at), contracts.factory);
  assert.equal(await child.nestingDepth(at), 0n);
  assert.equal(await child.closed(at), false);
  assert(await child.totalSupply(at) > 0n);
  const thresholds = routeThresholds(await factory.routeConfig(at), operator, guardian);

  const assets = await Promise.all([stock, clanker, leaf].map(async (token, i) => {
    const erc20 = new Contract(token, INDEX_ERC20_ABI, rpc);
    const symbol = stringValue(await erc20.symbol(at)), decimals = Number(bigintValue(await erc20.decimals(at)));
    assert(symbol && decimals <= 18);
    return { token, symbol, decimals, tab: ["Stocks", "Clanker", "Fusion"][i] };
  }));
  const codeHashes = Object.fromEntries(await Promise.all([...Object.values(contracts), manifest.preview].map(async target => {
    const code = await rpc.getCode(target, start.number);
    assert.notEqual(code, "0x");
    return [target, keccak256(code)];
  })));
  // The deployment tool also records runtime hashes for patched immutables.
  if (raw.receipts !== undefined) {
    const receipts = z.array(z.object({ address, runtimeHash: hash, hash, blockHash: hash })).parse(raw.receipts);
    for (const target of [contracts.executor, contracts.factory, manifest.preview]) {
      const recorded = receipts.find(item => item.address === target);
      assert(recorded && recorded.runtimeHash === codeHashes[target]);
      const receipt = await rpc.getTransactionReceipt(recorded.hash);
      assert.equal(receipt?.status, 1);
      assert.equal(receipt.contractAddress, target);
      assert.equal(receipt.blockHash, recorded.blockHash);
      assert.equal((await rpc.getBlock(receipt.blockNumber))?.hash, recorded.blockHash);
    }
  }
  assert.deepEqual(await canonical(rpc, app, start.number), start);
  const identity = { instance, pin, manifest, deployment, start, fixture, protocol, creator, buyer, funder, thresholds, assets, codeHashes };
  return { origin, endpoint, rpc, factory, cash, identity, head };
}
export type Fork = Awaited<ReturnType<typeof preflight>>;
export type Asset = Fork["identity"]["assets"][number];

export async function freshWallets({ rpc, factory, cash, identity }: Fork) {
  const { creator, buyer, fixture, manifest } = identity;
  for (const account of [creator, buyer]) {
    assert(await rpc.getBalance(account) > 0n);
    assert(await cash.balanceOf(account) >= (account === creator ? 2n : 1n) * cap);
  }
  assert.equal(await cash.allowance(creator, manifest.contracts.factory), 0n);
  // Refuse an already-used factory even if the local journal was moved.
  const logs = await rpc.getLogs({ address: manifest.contracts.factory, fromBlock: manifest.deploymentBlock,
    topics: factory.interface.encodeFilterTopics("PortfolioCreated", []) });
  assert.deepEqual(logs.map(log => getAddress(factory.interface.decodeEventLog("PortfolioCreated", log.data, log.topics).vault)),
    [fixture.leaf], "Expected only the preseeded V6 leaf");
}

// Shared signing and settlement surface. The populated preset has no fixture leaf.
export type BrowserFork = Pick<Fork, "rpc" | "factory" | "cash" | "head"> & {
  origin: URL;
  endpoint: string;
  identity: Pick<Fork["identity"], "creator" | "buyer" | "instance" | "manifest" | "protocol" | "thresholds" | "assets"> & {
    fixture: { operator: string; guardian: string; leaf?: string };
  };
};
