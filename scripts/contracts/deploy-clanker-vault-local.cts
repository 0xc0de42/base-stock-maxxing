import { asAddress } from "../../packages/fusion-read/src/readAddress";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Contract, ContractFactory, ZeroAddress, id, parseUnits, type TransactionReceipt } from "ethers";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment";
import { present } from "../lib/values.cts";
import { connectFork, fork, fail } from "./base-fork.cts";
import type { DeploymentReceipt } from "./deployment-types.cts";
import { forkStocks } from "./fork-stocks.cts";
import { loadHardhat } from "./hardhat-runtime.cts";
import { deployLocalPreview } from "./deploy-local-preview.cts";
import { routeHash, strategyFactoryArgs, strategyRoutes } from "./v6-browser-fixture.cts";
import { ax1, legacyMarkets, stockRegistry, v3Router, v4Hook, weth } from "./vault-base-markets.cts";

// Funded USOV exact-output and exact-input evidence at the Base fork pin.
const USOV = "0x5e5a06bC36e70A8af64316472DE18f3ceF94ccCc";
const USOV_SPACING = 200;
const USDC: string = fork.settlementToken;
const TOKEN_ABI = ["function balanceOf(address) view returns(uint256)", "function approve(address,uint256) returns(bool)"];
const FEES = { depositRate: 2_000_000, withdrawalRate: 2_000_000, accumulationBps: 7_000 };

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: "string" }, "previous-manifest": { type: "string" }, "base-markets": { type: "boolean" },
    "indexed-markets": { type: "boolean" }, "strategy-markets": { type: "boolean" },
  } });
  if (!values.manifest) throw new Error("Supply --manifest with a new output path.");
  const destination = path.resolve(values.manifest);
  if (fs.existsSync(destination)) throw new Error("Refusing to overwrite an existing deployment.");
  const previousManifest = values["previous-manifest"]
    ? parseIndexDeployment(JSON.parse(fs.readFileSync(values["previous-manifest"], "utf8"))) : undefined;
  if (previousManifest && previousManifest.chainId !== 31337) throw new Error("Expected a local deployment.");
  const previousIndexDeployment = previousManifest?.executionVersion === 5 ? previousManifest.previousIndexDeployment : previousManifest;
  const previousVaultDeployments = [];
  if (previousManifest?.executionVersion === 5) {
    const { previousIndexDeployment: _index, previousVaultDeployments: history, ...previous } = previousManifest;
    previousVaultDeployments.push(previous, ...(history ?? []));
    assert(previousVaultDeployments.length <= 6, "Too many previous vault deployments.");
  }
  const strategy = values["strategy-markets"];
  const indexed = strategy || values["indexed-markets"];
  const expanded = indexed || values["base-markets"];

  const provider = await connectFork();
  try {
    for (const entry of [previousIndexDeployment, ...previousVaultDeployments]) {
      if (!entry) continue;
      const previous = new Contract(entry.contracts.factory, ["function implementation() view returns(address)"], provider);
      assert.equal(await previous.implementation(), entry.contracts.implementation,
        "Previous manifest does not match this fork.");
    }
    const signer = await provider.getSigner(0);
    const treasury = await (await provider.getSigner(19)).getAddress();
    const payment = new Contract(USDC, TOKEN_ABI, signer);
    assert(await payment.balanceOf(signer.address) >= parseUnits("30", 6), "Fund demo account 0 before deploying.");
    const hre = loadHardhat();
    await hre.run("compile");
    const receipts: DeploymentReceipt[] = [];
    const record = (name: string, receipt: TransactionReceipt) => {
      assert.equal(receipt.status, 1, `${name} reverted.`);
      return { hash: receipt.hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash };
    };
    async function deploy(name: string, args: unknown[]) {
      const artifact = await hre.artifacts.readArtifact(name);
      const creator = new ContractFactory(artifact.abi, artifact.bytecode, signer);
      const result = await creator.deploy(...args);
      const receipt = present(await present(result.deploymentTransaction()).wait());
      receipts.push({ contract: name, address: present(receipt.contractAddress), ...record(name, receipt) });
      return new Contract(await result.getAddress(), artifact.abi, signer);
    }
    const olderMarkets = expanded && !indexed ? legacyMarkets(asAddress(fork.settlementToken)) : [];
    const stockPools = expanded ? await forkStocks(provider) : [];
    const stocks = expanded ? await deploy("AeroStockExecutor", [stockRegistry.factory, USDC,
      stockPools.map(stock => stock.address), stockPools.map(stock => stock.pool)]) : undefined;
    const market = expanded ? await deploy("FusionExecutor", [fork.native.poolManager, [fork.native.hook, v4Hook],
      fork.referenceFactory, v3Router, weth]) : await deploy("V4Executor", [fork.native.poolManager, [fork.native.hook]]);
    const verifier = await provider.getSigner(16);
    const routes = indexed
      ? await deploy("LocalClankerVaultExecution", [USDC, stocks?.target, market.target, fork.native.factory, verifier.address])
      : await deploy("ClankerVaultExecution", [USDC, stocks?.target ?? ZeroAddress, market.target, fork.native.factory, [
      { asset: USOV, tickSpacing: USOV_SPACING },
      ...(expanded ? [{ asset: ax1, tickSpacing: 200 }] : []),
    ], olderMarkets]);
    const allocation = strategy
      ? strategyRoutes((await provider.getSigner(3)).address, (await provider.getSigner(4)).address)
      : undefined;
    const factory = allocation
      ? await deploy("FusionStrategyFactory", [USDC, routes.target, treasury, ...strategyFactoryArgs(allocation)])
      : await deploy(indexed ? "LocalClankerVaultFactory" : "ClankerVaultFactory", [USDC, routes.target, treasury]);
    if (indexed) {
      assert.equal(await routes.routePolicyVersion(), 1n);
      assert.equal(await routes.verifier(), verifier.address);
      for (const stock of stockPools) assert.equal(await routes.assetKind(stock.address), 1n);
    } else assert.equal(await routes.isAssetSupported(USOV), true);
    assert.equal(await factory.executionVersion(), strategy ? 6n : 5n);
    assert.equal(await factory.issuanceModel(), "clanker-vault");
    const implementation = await factory.implementation();
    const vaultAbi = (await hre.artifacts.readArtifact("ClankerVault")).abi;

    async function seed(name: string, symbol: string, description: string, assets: string[], amounts: bigint[], cap: string) {
      const maxQuote = parseUnits(cap, 6);
      const allowance = await payment.approve(factory.target, maxQuote);
      record(`${symbol} allowance`, present(await allowance.wait()));
      const salt = id(`fusion-demo:${symbol}`);
      const predicted = await factory.predictVault(signer.address, salt);
      const block = present(await provider.getBlock("latest"));
      const result = await factory.createPortfolio({ name, symbol, salt, assets, amounts, maxQuote, fees: FEES,
        deadline: BigInt(block.timestamp + 300), metadataURI: `data:application/json,${encodeURIComponent(JSON.stringify({ description }))}` });
      const mined = present(await result.wait());
      const tx = record(symbol, mined);
      const vault = new Contract(predicted, vaultAbi, signer);
      assert(await factory.isVault(predicted));
      assert.equal(await vault.creator(), signer.address);
      assert(await vault.balanceOf(signer.address) > 0n);
      assert.deepEqual(Array.from(await vault.constituents()), assets);
      await Promise.all(assets.map(async (asset, i) => assert.equal(await vault.collateralBalance(asset), amounts[i])));
      const revoke = await payment.approve(factory.target, 0n);
      record(`${symbol} allowance reset`, present(await revoke.wait()));
      return { address: predicted as string, symbol, ...tx };
    }

    const demoVaults = [];
    if (!previousVaultDeployments.length && !indexed) {
      const growth = await seed("USOV Basket", "USVB", "Local Clanker Vault demonstration containing USOV and USDC.",
        [USOV, USDC], [parseUnits("1000000", 18), parseUnits("2", 6)], "10");
      const balanced = await seed("USOV Reserve", "USVR", "Local Clanker Vault demonstration with more USDC alongside USOV.",
        [USOV, USDC], [parseUnits("850000", 18), parseUnits("3", 6)], "10");
      const composite = await seed("USOV Composite", "USVC", "Local Clanker Vault demonstration containing two leaf vaults.",
        [growth.address, balanced.address], [parseUnits("1", 18), parseUnits("1", 18)], "10");
      demoVaults.push(growth, balanced, composite);
    }

    const executionVersion: 5 | 6 = strategy ? 6 : 5;
    const deploymentBlock = strategy
      ? present(receipts.find(receipt => receipt.contract === "FusionStrategyFactory")).blockNumber
      : receipts[0].blockNumber;
    const manifest = {
      schemaVersion: 1, issuanceModel: "clanker-vault", executionVersion, chainId: fork.chainId,
      settlementToken: USDC, deploymentBlock,
      contracts: { factory: await factory.getAddress(), implementation: asAddress(implementation), executor: await routes.getAddress() },
      assets: [{ address: USDC, label: "USDC" },
        ...(!indexed ? [{ address: USOV, label: "USOV" }] : []),
        ...(expanded && !indexed ? [{ address: ax1, label: "AX1" }] : []),
        ...olderMarkets.map(({ asset, label }) => ({ address: asset, label }))],
      receipts, demoVaults,
      ...(indexed && { routePolicyVersion: 1 }),
      ...(allocation && { routeConfigHash: routeHash(allocation), fork: { chainId: fork.upstreamChainId, blockNumber: fork.blockNumber, blockHash: fork.blockHash } }),
      ...(previousVaultDeployments.length && { previousVaultDeployments }),
      ...(previousIndexDeployment && { previousIndexDeployment }),
    };
    const preview = indexed ? await deployLocalPreview(provider, manifest) : undefined;
    const output = preview ? { ...manifest, preview: preview.address, receipts: [...receipts, preview] } : manifest;
    parseIndexDeployment(output);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, JSON.stringify(output, null, 2) + "\n", { flag: "wx" });
    console.log(`Staged ${factory.target} and ${demoVaults.length} new demo vaults in ${destination}.`);
  } finally {
    provider.destroy();
  }
}
main().catch(fail);
