import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Contract, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork.js";
import { INDEX_ERC20_ABI, ROUTE_TUPLE, STRATEGY_FACTORY_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { parseIndexDeployment, type StrategyDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { verifyStrategyWiring } from "../../packages/fusion-read/src/strategyWiring.js";
import { address, hash, instanceId } from "../../scripts/contracts/strategy-journal.mts";
import { addressValue, arrayValue, bigintValue, recordValue, stringValue } from "./assert-values.cts";
import { cap } from "./v6-fork.mts";

export const origin = new URL("http://127.0.0.1:3000");
export const endpoint = "http://127.0.0.1:8545";

function volume(name: "fork" | "indexed"): unknown {
  const project = process.env.FUSION_PRESET_PROJECT ?? "fusion-demo-indexed";
  assert(/^fusion-demo-indexed(?:-[a-z0-9-]+)?$/.test(project));
  return JSON.parse(execFileSync("docker", ["exec", project + "-anvil-1", "cat", "/demo/" + name + ".json"],
    { encoding: "utf8", timeout: 10_000 }));
}

export function checkConfig(input: unknown, expected: StrategyDeployment) {
  const config = recordValue(input);
  assert.equal(config.configured, true);
  assert.equal(config.localWalletRpc, endpoint);
  assert.deepEqual(parseIndexDeployment(config.indexDeployment ?? config.manifest), expected, "DEPLOYMENT_MISMATCH");
}

export async function presetFork(rpc: JsonRpcProvider, app: JsonRpcProvider, token: string, roles: "default" | "acceptance" = "default") {
  const raw = recordValue(volume("indexed"));
  const pin = parseBasePin(volume("fork"));
  assert.equal(pin.kind, "ok");
  assert.deepEqual(raw.fork, pin.value);
  const manifest = parseIndexDeployment(raw);
  assert.equal(manifest.executionVersion, 6);
  assert.equal(manifest.chainId, 31337);
  assert(manifest.deploymentBlock > pin.value.blockNumber);
  const id = await instanceId(rpc);
  assert.equal(id.kind, "some");
  const fork = recordValue(recordValue(await rpc.send("anvil_metadata", [])).forkedNetwork);
  assert.equal(Number(fork.forkBlockNumber), pin.value.blockNumber);
  assert.equal(fork.forkBlockHash, pin.value.blockHash);

  async function canonical(tag: number | "latest") {
    const block = await rpc.getBlock(tag);
    assert(block?.hash);
    assert.equal((await app.getBlock(block.number))?.hash, block.hash, "APP_BLOCK_MISMATCH");
    return { number: block.number, hash: block.hash, timestamp: block.timestamp };
  }
  assert.equal((await canonical(pin.value.blockNumber)).hash, pin.value.blockHash);
  const deployment = await canonical(manifest.deploymentBlock);
  const { contracts } = manifest;
  const receipts = z.array(z.object({ address, hash, blockHash: hash })).parse(raw.receipts);
  for (const target of [contracts.executor, contracts.factory, manifest.preview]) {
    const recorded = receipts.find(item => item.address === target);
    assert(recorded);
    const receipt = await rpc.getTransactionReceipt(recorded.hash);
    assert.equal(receipt?.status, 1);
    assert.equal(receipt.contractAddress, target);
    assert.equal(receipt.blockHash, recorded.blockHash);
    assert.equal((await canonical(receipt.blockNumber)).hash, recorded.blockHash);
  }

  const head = async () => {
    const response = await fetch(new URL("/api/config", origin), { redirect: "error", signal: AbortSignal.timeout(15_000) });
    assert(response.ok);
    checkConfig(await response.json(), manifest);
    assert.equal((await rpc.getNetwork()).chainId, 31337n);
    assert.equal((await app.getNetwork()).chainId, 31337n);
    assert.deepEqual(await instanceId(rpc), id);
    assert.deepEqual(await canonical(deployment.number), deployment);
    return canonical("latest");
  };
  const start = await head();
  await verifyStrategyWiring(rpc, manifest, start.number);
  const factory = new Contract(contracts.factory, STRATEGY_FACTORY_ABI, rpc);
  const cash = new Contract(manifest.settlementToken, INDEX_ERC20_ABI, rpc);
  const executor = new Contract(contracts.executor, [
    "function verifier() view returns(address)", "function routeDigest(address) view returns(bytes32)",
    `function registerRoute(address,address,${ROUTE_TUPLE},uint256,uint256)`,
    "event RouteRegistered(address indexed asset,address indexed issuer,bytes32 indexed digest,uint256 positionId)",
  ], rpc);
  const at = { blockTag: start.number };
  const accounts = z.array(address).min(19).parse(await rpc.send("eth_accounts", [])).map(addressValue);
  const creator = accounts[roles === "default" ? 18 : 13], buyer = accounts[roles === "default" ? 17 : 14];
  const routes = arrayValue(await factory.routeConfig(at));
  const fixture = { operator: addressValue(routes[0]), guardian: addressValue(routes[1]) };
  const thresholds = arrayValue(routes[4]).map(bigintValue);
  const protocol = addressValue(await factory.protocolRecipient(at));
  const verifier = addressValue(await executor.verifier(at));
  const reserved = [accounts[2], accounts[3], protocol, verifier, fixture.operator, fixture.guardian];
  assert(creator !== buyer && !reserved.includes(creator) && !reserved.includes(buyer));
  const launches = await rpc.getLogs({ address: contracts.factory, fromBlock: manifest.deploymentBlock,
    toBlock: start.number, topics: factory.interface.encodeFilterTopics("PortfolioCreated", [accounts[2]]) });
  assert(launches.length >= 96, "POPULATION_INCOMPLETE");
  for (const account of [creator, buyer]) {
    assert(await rpc.getBalance(account, start.number) > 0n);
    assert(await cash.balanceOf(account, at) >= cap);
  }
  const erc20 = new Contract(token, INDEX_ERC20_ABI, rpc);
  const symbol = stringValue(await erc20.symbol(at)), decimals = Number(bigintValue(await erc20.decimals(at)));
  assert(symbol && decimals <= 18);
  const assets = [{ token: addressValue(token), symbol, decimals, tab: "Clanker" }];
  const digest = hash.parse(await executor.routeDigest(token, at));
  const identity = { instance: id.value, pin: pin.value, manifest, deployment, start, creator, buyer, protocol, verifier,
    fixture, thresholds, assets, digest, seeded: launches.length };
  return { origin, endpoint, rpc, factory, cash, executor, identity, head };
}
export type PresetFork = Awaited<ReturnType<typeof presetFork>>;
