#!/usr/bin/env node
// Isolated funded Hardhat fixture. Canonical infrastructure addresses contain local
// fixture bytecode; the USDC-only basket never invokes external pricing or swaps.
import assert = require("node:assert/strict");
import path = require("node:path");
import { createRequire } from "node:module";
import { build } from "esbuild";
import type { IndexDeployment } from "../../frontend/src/fusion/index/types";
const root = path.resolve(__dirname, "../..");
const contractRequire = createRequire(path.join(root, "contracts/package.json"));
process.chdir(path.join(root, "contracts"));
const hre = contractRequire("hardhat");
const { ethers } = hre;

async function main() {
  assert.equal(hre.network.name, "hardhat", "Only the isolated in-process chain is permitted.");
  assert.equal((await ethers.provider.getNetwork()).chainId, 31337n);
  await hre.run("compile");
  const bundle = await build({ stdin: { resolveDir: path.join(root, "frontend/src/fusion"),
    contents: 'export * from "./index/client"; export * from "./live/journal"; export * from "./live/recovery";' },
    bundle: true, platform: "node", format: "cjs", write: false, external: ["ethers"] });
  const loaded = { exports: {} as typeof import("../../frontend/src/fusion/index/client") &
    typeof import("../../frontend/src/fusion/live/journal") & typeof import("../../frontend/src/fusion/live/recovery") };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(contractRequire, loaded, loaded.exports);
  const { IndexClient, acceptedInput, readEntries, journalScope, recoverTransactions } = loaded.exports;
  const [owner] = await ethers.getSigners();
  const manager = "0x498581fF718922c3f8e6A244956aF099B2652b2b";
  const v3Factory = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
  const router = "0x2626664c2603336E57B271c5C0b26F421741e481";
  const weth = "0x4200000000000000000000000000000000000006";
  async function deploy(name: string, ...args: unknown[]) {
    const contract = await (await ethers.getContractFactory(name)).deploy(...args);
    await contract.waitForDeployment();
    return contract;
  }
  async function install(address: string, source: { target: string }) {
    await hre.network.provider.send("hardhat_setCode", [address, await ethers.provider.getCode(source.target)]);
  }
  const wrapped = await deploy("FusionTestToken", "WETH", 18);
  await install(weth, wrapped);
  await install(v3Factory, await deploy("TypedTestV3Factory"));
  await install(router, await deploy("TypedTestV3Router", v3Factory, weth));
  // No PoolManager interaction occurs for a settlement-token-only basket.
  await install(manager, wrapped);
  const quote = await deploy("FusionTestToken", "USDC", 6);
  const executor = await deploy("FusionExecutor", manager, [], v3Factory, router, weth);
  const factory = await deploy("IndexFactory", quote.target, executor.target);
  const deployed = await factory.deploymentTransaction().wait();
  const manifest: IndexDeployment = { schemaVersion: 1, issuanceModel: "deposit", executionVersion: 2,
    chainId: 31337, settlementToken: quote.target, deploymentBlock: deployed.blockNumber,
    contracts: { factory: factory.target, executor: executor.target, implementation: await factory.implementation() } };
  await quote.mint(owner.address, 1_000_000_000n);
  const client = new IndexClient(manifest, ethers.provider);
  const create = await client.prepareCreate(owner.address, { name: "Journal", symbol: "JRN", description: "Local funded recovery",
    budgetUsdc: "100", slippagePercent: "1", picks: [{ address: quote.target, weight: "100" }] });
  assert.ok(create.predictedVault);
  const receipt = await client.execute({ q: create, signer: owner });
  assert.equal(receipt.status, 1);
  const vault = await ethers.getContractAt("IndexVault", create.predictedVault);
  const created = await vault.balanceOf(owner.address);
  assert.ok(created > 0n);
  assert.ok(await quote.allowance(owner.address, factory.target) < create.maxUsdc, "bounded creation approval was consumed");
  const deposit = await client.prepareDeposit(owner.address, create.predictedVault, "20", "1");
  await client.execute({ q: deposit, signer: owner });
  assert.equal(await vault.balanceOf(owner.address), created + deposit.shares);
  const redeem = await client.prepareRedeem({ account: owner.address, address: create.predictedVault, sharesText: "5", slippage: "1" });
  await client.execute({ q: redeem, signer: owner });
  const inKind = await client.prepareRedeem({ account: owner.address, address: create.predictedVault, sharesText: "5", slippage: "1", inKind: true });
  await client.execute({ q: inKind, signer: owner });
  assert.equal(await vault.balanceOf(owner.address), created + deposit.shares - 10n ** 19n);
  const scope = await acceptedInput(await journalScope(client, owner.address));
  const entries = await readEntries(client.provider, scope);
  assert.deepEqual(entries.map(row => row.step).sort(), ["approval", "approval", "create", "deposit", "redeem", "redeemInKind"].sort());
  assert.ok(entries.every(row => row.status === "confirmed" && row.hashes.length === 1 && !row.active));
  const nonce = await ethers.provider.getTransactionCount(owner.address);
  await recoverTransactions(client, owner.address);
  assert.equal(await ethers.provider.getTransactionCount(owner.address), nonce, "recovery never signs");
  // An old confirmed receipt must stop counting as canonical after snapshot rollback.
  const snapshot = await hre.network.provider.send("evm_snapshot");
  const next = await client.prepareDeposit(owner.address, create.predictedVault, "1", "1");
  const mined = await client.execute({ q: next, signer: owner });
  await hre.network.provider.send("evm_revert", [snapshot]);
  await hre.network.provider.send("evm_increaseTime", [10]);
  while (await ethers.provider.getBlockNumber() < mined.blockNumber) await hre.network.provider.send("evm_mine");
  await recoverTransactions(client, owner.address);
  const recovered = await readEntries(client.provider, scope);
  assert.equal(recovered.find(row => row.hashes.includes(mined.hash))?.status, "reorged");
  console.log("PASS funded index journal: exact bounded approvals, creation registration, deposit, quote/in-kind redemption, read-only recovery and real local-chain reorg invalidation.");
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
