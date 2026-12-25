/** Deploy once on the isolated, funded Base Anvil browser fork. --verify never sends a transaction. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Contract, ContractFactory, Interface, dataLength, keccak256,
  type InterfaceAbi, type JsonRpcProvider, type JsonRpcSigner } from "ethers";
import { z } from "zod";
import { err, ok, type Result } from "@fusion/catalog-contracts";
import { INDEX_ERC20_ABI, STRATEGY_FACTORY_ABI, STRATEGY_VAULT_ABI } from "../../packages/fusion-read/src/indexAbi";
import { parseIndexDeployment, type StrategyDeployment } from "../../packages/fusion-read/src/indexDeployment";
import { asAddress } from "../../packages/fusion-read/src/readAddress";
import { connectFork, fork } from "./base-fork.cts";
import { forkStocks } from "./fork-stocks.cts";
import { loadHardhat } from "./hardhat-runtime.cts";
import { strategyPin, verifyStrategyFork } from "./strategy-fork.cts";
import { address, hash, instanceId, json, runStep, save, type Journal } from "./strategy-journal.mts";
import { stockRegistry, v3Router, v4Hook, weth } from "./vault-base-markets.cts";
import { cap, checkLeaf, checkPreview, clanker, head, leafCreation, marketDigest, marketRoute,
  mixedPreview, routeHash, simulateCreation, stock, strategyFactoryArgs, strategyRoutes, usdc, weights }
  from "./v6-browser-fixture.cts";

const output = resolve(__dirname, "../../test-results/v6-browser");
const manifestFile = resolve(output, "manifest.json");
const fixtureFile = resolve(output, "fixture.json");
const names = ["AeroStockExecutor", "FusionExecutor", "LocalClankerVaultExecution",
  "FusionStrategyFactory", "LocalStrategyVaultPreview"] as const;
type Name = typeof names[number];
interface Artifact { abi: InterfaceAbi; bytecode: string; deployedBytecode: string }
const receiptSchema = z.object({
  contract: z.enum(names), address, hash, blockNumber: z.number().int().gt(strategyPin.blockNumber),
  blockHash: hash, runtimeHash: hash, initCodeBytes: z.number().int().positive().max(49152),
  runtimeBytes: z.number().int().positive().max(24576), gasUsed: z.string().regex(/^[1-9]\d*$/),
});
const evidenceSchema = z.object({ instance: hash, receipts: z.array(receiptSchema).length(names.length) });
const fixtureSchema = z.object({ leaf: address, stock: address, clanker: address, operator: address, guardian: address, instance: hash });
type Receipt = z.infer<typeof receiptSchema>;
type Fixture = z.infer<typeof fixtureSchema>;

export function deploymentMode(env: NodeJS.ProcessEnv, args: string[]): Result<"deploy" | "verify",
  "DISPOSABLE_BROWSER_FORK_REQUIRED" | "INVALID_ARGUMENTS"> {
  if (env.DISPOSABLE_VAULT_FORK !== "1" || env.RPC_URL !== "http://127.0.0.1:18546" ||
      !env.FUSION_BASE_FORK_FILE) return err("DISPOSABLE_BROWSER_FORK_REQUIRED");
  if (args.length === 0) return ok("deploy");
  return args.length === 1 && args[0] === "--verify" ? ok("verify") : err("INVALID_ARGUMENTS");
}

async function context(provider: JsonRpcProvider) {
  const current = await instanceId(provider);
  assert(current.kind === "some", "Missing Anvil instance");
  const users = await provider.listAccounts();
  const [deployer, buyer, protocol, operator, guardian] = users;
  const funder = users[15], verifier = users[16];
  const roles = [deployer, buyer, protocol, operator, guardian, funder, verifier];
  assert(roles.every(Boolean) && new Set(roles.map(s => s.address)).size === roles.length, "Missing distinct signers");
  for (const signer of [deployer, buyer, operator, guardian, funder, verifier])
    assert(await provider.getBalance(signer.address) > 0n, "Missing local gas");
  const routes = strategyRoutes(operator.address, guardian.address);
  const quote = new Contract(usdc, INDEX_ERC20_ABI, provider);
  const stockPools = await forkStocks(provider);
  const hre = loadHardhat();
  await hre.run("compile");
  const artifact = (name: Name): Promise<Artifact> => hre.artifacts.readArtifact(name);
  return { provider, deployer, protocol, operator, guardian, funder, verifier, quote, routes, stockPools, artifact,
    instance: current.value };
}
type Context = Awaited<ReturnType<typeof context>>;

async function deploy(ctx: Context) {
  const { provider, deployer, protocol, funder, verifier, quote, routes, stockPools, instance } = ctx;
  assert(await quote.balanceOf(deployer.address) >= cap, "Fund account 0 with 5 USDC");
  assert(await quote.balanceOf(funder.address) >= 2n * cap, "Fund account 15 with 10 USDC");
  const receipts: Receipt[] = [];
  const directory = resolve(output, instance);
  mkdirSync(directory, { recursive: true });
  const path = resolve(directory, "deployment.json");
  const journal: Journal = { version: 6, instance, firstBlock: await provider.getBlockNumber(),
    configuration: routeHash(routes), entries: [] };
  // Exclusive creation also prevents a second run after a lost deployment response.
  writeFileSync(path, json(journal), { flag: "wx", mode: 0o600 });
  async function send(name: string, signer: JsonRpcSigner, to: string | null, data: string) {
    const position = journal.entries.length;
    const before = await provider.getBlockNumber();
    const step = { name, signer, to, data, review: {} };
    let result = await runStep(provider, journal, path, position, before, step, "execute");
    // Anvil can acknowledge a submission before a cold fork read finishes mining it.
    // Reconcile the original intent only. Inspection can never submit a second transaction.
    for (let attempt = 0; attempt < 60 && result.kind === "error" && result.error === "UNRESOLVED"; attempt++) {
      await delay(500);
      result = await runStep(provider, journal, path, position, before, step, "inspect");
      if (result.kind === "ok" || result.error === "REVERTED") save(path, journal);
    }
    assert(result.kind === "ok", result.kind === "error" ? name + " " + result.error : undefined);
    return result.value;
  }
  async function create(name: Name, args: readonly unknown[], signer = deployer) {
    const artifact = await ctx.artifact(name);
    const { data } = await new ContractFactory(artifact.abi, artifact.bytecode).getDeployTransaction(...args);
    const initCodeBytes = dataLength(data);
    assert(initCodeBytes <= 49152 && dataLength(artifact.deployedBytecode) <= 24576, "Contract size limit");
    const receipt = await send(name, signer, null, data);
    assert(receipt.contractAddress);
    const address = asAddress(receipt.contractAddress);
    const code = await provider.getCode(address);
    const runtimeBytes = dataLength(code);
    assert.equal(runtimeBytes, dataLength(artifact.deployedBytecode));
    receipts.push(receiptSchema.parse({ contract: name, address, hash: receipt.hash, blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash, runtimeHash: keccak256(code), initCodeBytes, runtimeBytes, gasUsed: String(receipt.gasUsed) }));
    return address;
  }

  const stocks = await create("AeroStockExecutor", [stockRegistry.factory, usdc,
    stockPools.map(m => m.address), stockPools.map(m => m.pool)]);
  const market = await create("FusionExecutor", [fork.native.poolManager, [fork.native.hook, v4Hook],
    fork.referenceFactory, v3Router, weth]);
  const executor = await create("LocalClankerVaultExecution", [usdc, stocks, market, fork.native.factory, verifier.address]);
  const registry = new Interface((await ctx.artifact("LocalClankerVaultExecution")).abi);
  await send("register-AX1", verifier, executor, registry.encodeFunctionData("registerRoute",
    [clanker, fork.native.factory, marketRoute, 0, (await head(provider)).timestamp + 600]));

  const factory = await create("FusionStrategyFactory", [usdc, executor, protocol.address, ...strategyFactoryArgs(routes)]);
  const deploymentBlock = receipts[receipts.length - 1].blockNumber;
  const target = new Contract(factory, STRATEGY_FACTORY_ABI, provider);
  const implementation = asAddress(address.parse(await target.implementation()));
  const preview = await create("LocalStrategyVaultPreview", [factory], funder);
  const manifest = {
    schemaVersion: 1, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 6, routePolicyVersion: 1,
    contracts: { factory, implementation, executor }, deploymentBlock, settlementToken: usdc, preview,
    routeConfigHash: routeHash(routes), assets: [{ address: usdc, label: "USDC" }, { address: clanker, label: "AX1" }],
    receipts, instance, fork: strategyPin,
  } satisfies StrategyDeployment & { receipts: Receipt[]; instance: string; fork: typeof strategyPin };
  const simulator = await checkDeployment(ctx, manifest);
  await send("preview-allowance", funder, usdc, quote.interface.encodeFunctionData("approve", [preview, 2n * cap]));
  await checkPreview(provider, manifest, funder.address, (await ctx.artifact("LocalStrategyVaultPreview")).deployedBytecode);

  const seed = await leafCreation(provider);
  const leaf = asAddress(address.parse(await target.predictVault(deployer.address, seed.salt)));
  const data = target.interface.encodeFunctionData("createPortfolio", [seed, weights]);
  const expected = await simulateCreation(provider, simulator, target, data);
  const before = await quote.balanceOf(deployer.address);
  await send("leaf-allowance", deployer, usdc, quote.interface.encodeFunctionData("approve", [factory, cap]));
  const creation = await send("V6LEAF", deployer, factory, data);
  assert.equal(await quote.allowance(deployer.address, factory), 0n);
  assert.equal(before - await quote.balanceOf(deployer.address), expected.spent);
  const vault = new Contract(leaf, STRATEGY_VAULT_ABI, provider);
  assert.equal(await vault.balanceOf(deployer.address), expected.shares);
  assert.equal(await vault.totalSupply(), expected.shares);
  assert.equal(await vault.collateralBalance(seed.assets[0]), seed.amounts[0]);
  const fixture = { leaf, stock, clanker, operator: ctx.operator.address, guardian: ctx.guardian.address, instance };
  return { manifest: { ...manifest, demoVaults: [{ address: leaf, symbol: seed.symbol, hash: creation.hash,
    blockNumber: creation.blockNumber, blockHash: creation.blockHash, gasUsed: String(creation.gasUsed) }] }, fixture };
}

async function checkDeployment(ctx: Context, input: unknown) {
  const { provider, instance, protocol, verifier, routes, stockPools } = ctx;
  const manifest = parseIndexDeployment(input);
  assert(manifest.executionVersion === 6 && manifest.routeConfigHash === routeHash(routes));
  const { contracts, preview, deploymentBlock } = manifest;
  assert(manifest.assets?.some(asset => asset.address === clanker));
  const evidence = evidenceSchema.parse(input);
  assert.equal(evidence.instance, instance, "Wrong Anvil instance");
  const [stocks, market, execution, deployment, simulation] = evidence.receipts;
  assert.equal(deploymentBlock, deployment.blockNumber);
  assert.equal(deployment.address, contracts.factory);
  assert.equal(execution.address, contracts.executor);
  assert.equal(simulation.address, preview);
  for (const [i, saved] of evidence.receipts.entries()) {
    assert.equal(saved.contract, names[i]);
    const receipt = await provider.getTransactionReceipt(saved.hash);
    assert(receipt?.status === 1 && receipt.contractAddress === saved.address && receipt.blockNumber === saved.blockNumber
      && receipt.blockHash === saved.blockHash && (await provider.getBlock(saved.blockNumber))?.hash === saved.blockHash);
    const code = await provider.getCode(saved.address);
    assert(code !== "0x" && keccak256(code) === saved.runtimeHash && dataLength(code) === saved.runtimeBytes);
  }
  const policy = new Contract(contracts.executor, (await ctx.artifact("LocalClankerVaultExecution")).abi, provider);
  assert.equal(await policy.settlementToken(), usdc);
  assert.equal(await policy.stocks(), stocks.address);
  assert.equal(await policy.market(), market.address);
  assert.equal(await policy.verifier(), verifier.address);
  assert.equal(await policy.routePolicyVersion(), 1n);
  assert.equal(await policy.nativeFactory(), fork.native.factory);
  assert.equal(await policy.hook(), fork.native.hook);
  assert.equal(await policy.assetKind(clanker), 2n);
  assert.equal(await policy.routeDigest(clanker), marketDigest);
  for (const entry of stockPools) {
    assert.equal(await policy.assetKind(entry.address), 1n);
    assert.equal(await policy.stockPool(entry.address), entry.pool);
  }
  const target = new Contract(contracts.factory, STRATEGY_FACTORY_ABI, provider);
  assert.equal(await target.executionVersion(), 6n);
  assert.equal(await target.issuanceModel(), "clanker-vault");
  assert.equal(await target.implementation(), contracts.implementation);
  assert.equal(await target.MAX_LAUNCH_USDC(), cap);
  assert.equal(routeHash(await target.routeConfig()), manifest.routeConfigHash);
  const vault = new Contract(contracts.implementation, STRATEGY_VAULT_ABI, provider);
  assert.equal(await vault.factory(), contracts.factory);
  for (const contract of [target, vault]) {
    assert.equal(await contract.settlementToken(), usdc);
    assert.equal(await contract.executor(), contracts.executor);
    assert.equal(await contract.protocolRecipient(), protocol.address);
  }
  const artifact = await ctx.artifact("LocalStrategyVaultPreview");
  assert.equal(simulation.runtimeHash, keccak256(artifact.deployedBytecode));
  const simulator = new Contract(preview, artifact.abi, provider);
  assert.equal(await simulator.funder(), ctx.funder.address);
  assert.equal(await simulator.factory(), contracts.factory);
  assert.equal(await simulator.routeConfigHash(), manifest.routeConfigHash);
  return simulator;
}

async function verify(ctx: Context, input: unknown, saved: unknown) {
  const fixture: Fixture = fixtureSchema.parse(saved);
  assert.deepEqual(fixture, { leaf: fixture.leaf, stock, clanker, operator: ctx.operator.address,
    guardian: ctx.guardian.address, instance: ctx.instance });
  const manifest = parseIndexDeployment(input);
  assert(manifest.executionVersion === 6);
  const simulator = await checkDeployment(ctx, input);
  const preview = await ctx.artifact("LocalStrategyVaultPreview");
  await checkPreview(ctx.provider, manifest, ctx.funder.address, preview.deployedBytecode);
  const leaf = asAddress(fixture.leaf);
  await checkLeaf(ctx.provider, manifest, leaf, ctx.deployer.address);
  const result = await mixedPreview(ctx.provider, manifest, leaf, simulator);
  assert.deepEqual(await instanceId(ctx.provider), { kind: "some", value: ctx.instance });
  console.log("V6 mixed preview", json(result));
  return result;
}

async function main() {
  const mode = deploymentMode(process.env, process.argv.slice(2));
  if (mode.kind === "error") return mode;
  if (fork.chainId !== 31337 || fork.upstreamChainId !== strategyPin.chainId || fork.blockNumber !== strategyPin.blockNumber
      || fork.blockHash !== strategyPin.blockHash || fork.settlementToken !== usdc) return err("WRONG_PIN");
  if (mode.value === "deploy" && (existsSync(manifestFile) || existsSync(fixtureFile)))
    return err("DEPLOYMENT_EXISTS_USE_VERIFY");
  const provider = await connectFork();
  try {
    const forkCheck = await verifyStrategyFork(provider);
    if (forkCheck.kind === "error") return forkCheck;
    const ctx = await context(provider);
    if (mode.value === "verify") {
      await verify(ctx, JSON.parse(readFileSync(manifestFile, "utf8")), JSON.parse(readFileSync(fixtureFile, "utf8")));
    } else {
      const { manifest, fixture } = await deploy(ctx);
      const simulation = await verify(ctx, manifest, fixture);
      writeFileSync(fixtureFile, json(fixture) + "\n", { flag: "wx" });
      writeFileSync(manifestFile, json({ ...manifest, simulation }) + "\n", { flag: "wx" });
    }
    return ok(true);
  } finally {
    provider.destroy();
  }
}

if (require.main === module) main().then(result => {
  if (result.kind === "error") {
    console.error(result.error);
    process.exitCode = 1;
  } else console.log("Verified V6 browser manifest and fixture in test-results/v6-browser.");
}).catch((error: unknown) => {
  console.error("V6_BROWSER_DEPLOYMENT_FAILED", error instanceof assert.AssertionError && !error.generatedMessage
    ? error.message : "Check the local fork, artifact bindings and deployment journal.");
  process.exitCode = 1;
});
