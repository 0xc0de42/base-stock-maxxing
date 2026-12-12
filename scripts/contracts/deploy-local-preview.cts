import assert from "node:assert/strict";
import { Contract, ContractFactory, type JsonRpcProvider } from "ethers";
import { parseIndexDeployment } from "../../packages/fusion-read/src/indexDeployment";
import { present } from "../lib/values.cts";
import { fork } from "./base-fork.cts";
import type { DeploymentReceipt } from "./deployment-types.cts";
import { loadHardhat } from "./hardhat-runtime.cts";

const budget = 10_000_000n;
const usdcAbi = [
  "function balanceOf(address) view returns(uint256)",
  "function approve(address,uint256) returns(bool)",
  "function allowance(address,address) view returns(uint256)",
];

/** Called with a pinned Anvil provider from connectFork() after compiling local contracts. */
export async function deployLocalPreview(provider: JsonRpcProvider, input: unknown): Promise<DeploymentReceipt> {
  const deployment = parseIndexDeployment(input);
  assert(deployment.executionVersion === 5 && deployment.routePolicyVersion === 1 && !deployment.preview,
    "Expected an indexed local factory without an existing preview.");
  assert.equal((await provider.getNetwork()).chainId, 31337n);
  assert.equal((await provider.getBlock(fork.blockNumber))?.hash, fork.blockHash);
  const hre = loadHardhat();
  const { factory, implementation, executor } = deployment.contracts;
  const target = new Contract(factory, (await hre.artifacts.readArtifact("LocalClankerVaultFactory")).abi, provider);
  assert.equal(await target.implementation(), implementation);
  assert.equal(await target.executor(), executor);
  assert.equal(await target.settlementToken(), deployment.settlementToken);
  assert.equal(await target.MAX_LAUNCH_USDC(), budget / 2n);

  const signer = await provider.getSigner(15);
  const quote = new Contract(deployment.settlementToken, usdcAbi, signer);
  assert(await quote.balanceOf(signer.address) >= budget, "Fund demo account 15 with 10 USDC before deploying.");
  const contract = "LocalVaultPreview";
  const artifact = await hre.artifacts.readArtifact(contract);
  const result = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(factory);
  const receipt = present(await present(result.deploymentTransaction()).wait());
  assert.equal(receipt.status, 1);
  const address = present(receipt.contractAddress);
  const preview = new Contract(address, artifact.abi, provider);
  assert.equal(await preview.factory(), factory);
  assert.equal(await preview.funder(), signer.address);
  const approval = await quote.approve(address, budget);
  assert.equal((await approval.wait()).status, 1);
  assert.equal(await quote.allowance(signer.address, address), budget);
  console.log(`Local preview ${address}, 10 USDC demo allowance ${approval.hash}.`);
  return { contract, address, hash: receipt.hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash };
}
