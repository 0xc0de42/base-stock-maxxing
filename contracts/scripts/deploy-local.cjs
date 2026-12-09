'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { JsonRpcProvider, Contract, ContractFactory } = require('ethers');
async function main() {
  const provider = new JsonRpcProvider('http://127.0.0.1:8545');
  if ((await provider.getNetwork()).chainId !== 31337n) throw new Error('Requires local chain 31337');
  await provider.send('anvil_nodeInfo', []);
  const destination = path.resolve(__dirname, '../../frontend/config/deployment.json');
  if (fs.existsSync(destination)) throw new Error('Deployment configuration already exists; preserve it before redeploying.');
  const signer = await provider.getSigner(0);
  const native = {
    factory: '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0',
    hook: '0x5E320eA6278107968C119942E57d876c5F922AcC',
    buyAdapter: '0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544',
    feeEscrow: '0x5dd237d1f716C65426CCd2FAe82B95109825FA61',
    poolManager: '0x498581fF718922c3f8e6A244956aF099B2652b2b'
  };
  const settlementToken = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const maxSupply = await new Contract(native.factory, ['function launchSupply() view returns(uint256)'], provider).launchSupply();
  let deploymentBlock;
  async function deploy(name, args) {
    const artifact = require('../dist/' + name + '.json');
    const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
    const receipt = await contract.deploymentTransaction().wait();
    deploymentBlock ??= receipt.blockNumber;
    console.log(name, contract.target);
    return contract.target;
  }
  const inventory = await deploy('FusionInventory', [native.poolManager]);
  const executor = await deploy('V4Executor', [native.poolManager, [native.hook]]);
  const guard = await deploy('V3TwapGuard', ['0x33128a8fC17869897dcE68Ed026d694621f6FDfD', 3000]);
  const adapter = await deploy('FusionClankerAdapter', [native.factory, native.buyAdapter]);
  const implementation = await deploy('FusionVault', [settlementToken, maxSupply, adapter, executor, guard, inventory]);
  const factory = await deploy('FusionClankerFactory', [implementation]);
  fs.writeFileSync(destination, JSON.stringify({schemaVersion: 1, venue: 'clanker', chainId: 31337, deploymentBlock,
    settlementToken, maxSupply: maxSupply.toString(), contracts: {inventory, executor, guard, adapter, implementation, factory},
    native, allowedHooks: [native.hook], referenceFee: 3000}, null, 2) + '\n');
}
main().catch(error => { console.error(error.shortMessage || error.message); process.exitCode = 1; });
