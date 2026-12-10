import { present } from "../lib/values.cts";
("use strict");
import fs = require("node:fs");
import path = require("node:path");
import { parseArgs } from "node:util";
import { ContractFactory, Contract } from "ethers";
import { loadHardhat } from "./hardhat-runtime.cts";
import { reviewedHooks } from "./deployment-policy.cts";
import { connectFork, fork, fail } from "./base-fork.cts";
import type { DeploymentReceipt } from "./deployment-types.cts";
const stable = require("../../frontend/config/base-usdt-route.json");

async function main() {
  const { values } = parseArgs({ options: { manifest: { type: "string" } } });
  if (!values.manifest)
    throw new Error("Supply --manifest with a new isolated deployment path.");
  const destination = path.resolve(values.manifest);
  if (fs.existsSync(destination))
    throw new Error("Refusing to overwrite an existing deployment.");
  const provider = await connectFork();
  const hre = loadHardhat();
  await hre.run("compile");
  const hooks = reviewedHooks();
  const signer = await provider.getSigner(0);
  const receipts: DeploymentReceipt[] = [];
  async function deploy(name: string, args: unknown[]) {
    const a = await hre.artifacts.readArtifact(name);
    if ((a.deployedBytecode.length - 2) / 2 > 24576)
      throw new Error(`${name} exceeds runtime limit.`);
    const cf = new ContractFactory(a.abi, a.bytecode, signer);
    const tx = await cf.getDeployTransaction(...args);
    if ((tx.data.length - 2) / 2 > 49152)
      throw new Error(`${name} exceeds creation limit.`);
    const c = await cf.deploy(...args);
    const receipt = present(await present(c.deploymentTransaction()).wait());
    receipts.push({
      contract: name,
      address: present(receipt.contractAddress),
      hash: present(receipt).hash,
      blockNumber: present(receipt).blockNumber,
      blockHash: present(receipt).blockHash,
    });
    console.log(`${name}: ${c.target}`);
    return c as Contract;
  }
  const execution = await deploy("FusionExecutor", [
    fork.native.poolManager,
    hooks,
    stable.v3Factory,
    stable.swapRouter,
    "0x4200000000000000000000000000000000000006",
  ]);
  const factory = await deploy("IndexFactory", [
    fork.settlementToken,
    execution.target,
  ]);
  const implementation = await factory.implementation();
  const vault = new Contract(
    implementation,
    (await hre.artifacts.readArtifact("IndexVault")).abi,
    provider,
  );
  if (
    (await factory.issuanceModel()) !== "deposit" ||
    (await factory.executionVersion()) !== 2n ||
    (await factory.settlementToken()) !== fork.settlementToken ||
    (await factory.executor()) !== execution.target ||
    (await vault.factory()) !== factory.target ||
    (await vault.executor()) !== execution.target ||
    (await vault.settlementToken()) !== fork.settlementToken ||
    !(await vault.closed()) ||
    (await execution.v3Factory()).toLowerCase() !==
      stable.v3Factory.toLowerCase() ||
    (await execution.v3Router()).toLowerCase() !==
      stable.swapRouter.toLowerCase()
  )
    throw new Error("Deployment wiring mismatch.");
  const manifest = {
    schemaVersion: 1,
    status: "deployed",
    issuanceModel: "deposit" as const,
    executionVersion: 2,
    venue: "clanker" as const,
    chainId: fork.chainId,
    settlementToken: fork.settlementToken,
    deploymentBlock: receipts[0].blockNumber,
    contracts: {
      factory: factory.target,
      implementation,
      executor: execution.target,
    },
    native: fork.native,
    allowedHooks: hooks,
    receipts,
    assets: [
      {
        address: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC",
        label: "TEST",
        route: {
          kind: "v4" as const,
          pools: [
            {
              currency0: fork.settlementToken,
              currency1: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC",
              fee: 0,
              tickSpacing: 200,
              hooks: fork.native.hook,
            },
          ],
        },
      },
      { address: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69", label: "NOICE" },
      { address: "0x7da8dE695e6fC0A8e53e764108f613896912E9B2", label: "PINKY" },
    ],
    fork: {
      chainId: fork.upstreamChainId,
      blockNumber: fork.blockNumber,
      blockHash: fork.blockHash,
    },
  };
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, JSON.stringify(manifest, null, 2) + "\n", {
    flag: "wx",
  });
  console.log(`Verified deposit-driven deployment and wrote ${destination}`);
  provider.destroy();
}
main().catch(fail);
