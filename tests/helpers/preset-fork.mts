import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Contract, FetchRequest, JsonRpcProvider } from "ethers";
import { z } from "zod";
import { parseReads } from "../../packages/fusion-read/src/readRpc.js";
import { parseBasePin } from "../../packages/fusion-read/src/baseFork.js";
import { INDEX_ERC20_ABI, ROUTE_TUPLE, FEE_VAULT_FACTORY_ABI } from "../../packages/fusion-read/src/indexAbi.js";
import { parseIndexDeployment, type IndexedVaultDeployment } from "../../packages/fusion-read/src/indexDeployment.js";
import { verifyVaultWiring } from "../../packages/fusion-read/src/vaultWiring.js";
import { accounts } from "../../scripts/demo/accounts.cts";
import { address, hash } from "./preset-evidence.mts";
import { addressValue, arrayValue, bigintValue, recordValue, stringValue } from "./assert-values.cts";
import { cap } from "./preset-inputs.mts";

export const origin = new URL("http://127.0.0.1:3000");
export const endpoint = "http://127.0.0.1:8546";

// A newly mined head can temporarily fence the wallet listener while
// verification catches up. Only retry requests admitted by its read schema.
// Signed writes use the journal's separate, single-attempt transport.
export function walletReader() {
  const request = new FetchRequest(endpoint);
  request.setThrottleParams({ maxAttempts: 13 });
  request.retryFunc = async () => false;
  request.processFunc = async (sent, response) => {
    if ((response.statusCode === 503 || response.statusCode === 429) && sent.body) {
      const payload: unknown = JSON.parse(new TextDecoder().decode(sent.body));
      if (parseReads(payload).kind === "ok") response.throwThrottleError("Wallet read temporarily unavailable", response.statusCode === 429 ? 5000 : 2000);
    }
    return response;
  };
  return new JsonRpcProvider(request, undefined, { cacheTimeout: -1, pollingInterval: 1000 });
}

function anvil(...args: string[]): unknown {
  const project = process.env.FUSION_PRESET_PROJECT ?? "fusion-demo-indexed";
  assert(/^fusion-demo-indexed(?:-[a-z0-9-]+)?$/.test(project));
  return JSON.parse(execFileSync("docker", ["exec", project + "-anvil-1", ...args],
    { encoding: "utf8", timeout: 10_000 }));
}

function volume(name: "fork" | "indexed" | "population/D0001" | "population/D0002" | "population/D0003"): unknown {
  return anvil("cat", "/demo/" + name + ".json");
}

// Operator evidence is local to the disposable fixture. Never expose metadata
// or account enumeration on the wallet listener.
function instance() {
  const response = anvil("node", "-e", `
    fetch("http://127.0.0.1:8545", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_metadata", params: [] }),
    }).then(reply => reply.text()).then(console.log)`);
  return z.object({ id: z.literal(1), result: z.object({ instanceId: hash, chainId: z.literal(31337),
    forkedNetwork: z.object({ forkBlockNumber: z.int(), forkBlockHash: hash }) }) }).parse(response).result;
}

export function seededVault(symbol: "D0001" | "D0002" | "D0003") {
  const record = z.object({ complete: z.literal(true), symbol: z.literal(symbol), vault: address, creation: hash });
  return record.parse(volume(`population/${symbol}`));
}

export function checkConfig(input: unknown, expected: IndexedVaultDeployment) {
  const config = recordValue(input);
  assert.equal(config.configured, true);
  assert.equal(config.localWalletRpc, endpoint);
  assert.deepEqual(parseIndexDeployment(config.indexDeployment ?? config.manifest), expected, "DEPLOYMENT_MISMATCH");
}

export async function presetFork(rpc: JsonRpcProvider, app: JsonRpcProvider,
  selected: { token: string; tab: "Stocks" | "Clanker" } | undefined, roles: "default" | "acceptance" = "default") {
  const raw = recordValue(volume("indexed"));
  const pin = parseBasePin(volume("fork"));
  assert.equal(pin.kind, "ok");
  assert.deepEqual(raw.fork, pin.value);
  const manifest = parseIndexDeployment(raw);
  assert.equal(manifest.executionVersion, 5);
  assert(manifest.routePolicyVersion === 1 || manifest.routePolicyVersion === 2);
  assert.equal(manifest.chainId, 31337);
  assert(manifest.deploymentBlock > pin.value.blockNumber);
  const id = instance();
  const fork = id.forkedNetwork;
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
    assert.deepEqual(instance(), id);
    assert.deepEqual(await canonical(deployment.number), deployment);
    return canonical("latest");
  };
  const start = await head();
  await verifyVaultWiring(rpc, manifest, start.number);
  const factory = new Contract(contracts.factory, FEE_VAULT_FACTORY_ABI, rpc);
  const cash = new Contract(manifest.settlementToken, INDEX_ERC20_ABI, rpc);
  const executor = new Contract(contracts.executor, [
    "function verifier() view returns(address)", "function routeDigest(address) view returns(bytes32)",
    `function registerRoute(address,address,${ROUTE_TUPLE},uint256,uint256)`,
    "event RouteRegistered(address indexed asset,address indexed issuer,bytes32 indexed digest,uint256 positionId)",
  ], rpc);
  const at = { blockTag: start.number };
  const wallets = accounts().map(wallet => addressValue(wallet.address));
  const creator = wallets[roles === "default" ? 18 : 13], buyer = wallets[roles === "default" ? 17 : 14];
  const protocol = addressValue(await factory.protocolRecipient(at));
  const verifier = addressValue(await executor.verifier(at));
  const reserved = [wallets[2], wallets[3], protocol, verifier];
  assert(creator !== buyer && !reserved.includes(creator) && !reserved.includes(buyer));
  const launches = await rpc.getLogs({ address: contracts.factory, fromBlock: manifest.deploymentBlock,
    toBlock: start.number, topics: factory.interface.encodeFilterTopics("PortfolioCreated", [wallets[2]]) });
  assert(launches.length >= 96, "POPULATION_INCOMPLETE");
  for (const account of [creator, buyer]) {
    assert(await rpc.getBalance(account, start.number) > 0n);
    assert(await cash.balanceOf(account, at) >= cap);
  }
  const assets: { token: string; symbol: string; decimals: number; tab: string }[] = [];
  if (selected) {
    const erc20 = new Contract(selected.token, INDEX_ERC20_ABI, rpc);
    const symbol = stringValue(await erc20.symbol(at)), decimals = Number(bigintValue(await erc20.decimals(at)));
    assert(symbol && decimals <= 18);
    assets.push({ token: addressValue(selected.token), symbol, decimals, tab: selected.tab });
  }
  const digest = selected?.tab === "Clanker" ? hash.parse(await executor.routeDigest(selected.token, at)) : undefined;
  const identity = { instance: id.instanceId, pin: pin.value, manifest, deployment, start, creator, buyer, protocol, verifier,
    seeder: wallets[2], assets, digest, seeded: launches.length };
  return { origin, endpoint, rpc, factory, cash, executor, identity, head };
}
export type PresetFork = Awaited<ReturnType<typeof presetFork>>;
