'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { ContractFactory, Contract } = require('ethers');
const { loadHardhat } = require('./hardhat-runtime.cjs');
const { reviewedHooks } = require('./deployment-policy.cjs');
const { connectFork, fork, fail } = require('./base-fork.cjs');
const stable = require('../../frontend/config/base-usdt-route.json');

async function main() {
  const { values } = parseArgs({ options: { manifest: { type: 'string' } } });
  if (!values.manifest) throw new Error('Supply --manifest with a new isolated deployment path.');
  const destination = path.resolve(values.manifest);
  if (fs.existsSync(destination)) throw new Error('Refusing to overwrite an existing deployment.');
  const provider = await connectFork();
  const hre = loadHardhat();
  await hre.run('compile');
  const hooks = reviewedHooks();
  const signer = await provider.getSigner(0), receipts = [];
  async function deploy(name, args) {
    const a = await hre.artifacts.readArtifact(name);
    if ((a.deployedBytecode.length - 2) / 2 > 24576) throw new Error(`${name} exceeds runtime limit.`);
    const cf = new ContractFactory(a.abi, a.bytecode, signer);
    const tx = await cf.getDeployTransaction(...args);
    if ((tx.data.length - 2) / 2 > 49152) throw new Error(`${name} exceeds creation limit.`);
    const c = await cf.deploy(...args);
    const receipt = await c.deploymentTransaction().wait();
    receipts.push({contract:name,address:receipt.contractAddress,hash:receipt.hash,blockNumber:receipt.blockNumber,blockHash:receipt.blockHash});
    console.log(`${name}: ${c.target}`);
    return c;
  }
  const execution = await deploy('FusionExecutor', [fork.native.poolManager, hooks, stable.v3Factory, stable.swapRouter, '0x4200000000000000000000000000000000000006']);
  const factory = await deploy('IndexFactory', [fork.settlementToken, execution.target]);
  const implementation = await factory.implementation();
  const vault = new Contract(implementation, (await hre.artifacts.readArtifact('IndexVault')).abi, provider);
  if (await factory.issuanceModel() !== 'deposit' || await factory.executionVersion() !== 2n
      || await factory.settlementToken() !== fork.settlementToken || await factory.executor() !== execution.target
      || await vault.factory() !== factory.target || await vault.executor() !== execution.target
      || await vault.settlementToken() !== fork.settlementToken || !await vault.closed()
      || (await execution.v3Factory()).toLowerCase() !== stable.v3Factory.toLowerCase()
      || (await execution.v3Router()).toLowerCase() !== stable.swapRouter.toLowerCase()) throw new Error('Deployment wiring mismatch.');
  const manifest = { schemaVersion:1, status:'deployed', issuanceModel:'deposit', executionVersion:2, venue:'clanker', chainId:fork.chainId,
    settlementToken:fork.settlementToken, deploymentBlock:receipts[0].blockNumber,
    contracts:{factory:factory.target,implementation,executor:execution.target},
    native:fork.native, allowedHooks:hooks, receipts,
    assets:[{address:'0xc6113b61cCf7184C44C12016E6739ac40f48CcCC',label:'TEST',route:{kind:'v4',pools:[{
      currency0:fork.settlementToken,currency1:'0xc6113b61cCf7184C44C12016E6739ac40f48CcCC',fee:0,tickSpacing:200,hooks:fork.native.hook
    }]}},{address:'0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69',label:'NOICE'},{address:'0x7da8dE695e6fC0A8e53e764108f613896912E9B2',label:'PINKY'}],
    fork:{chainId:fork.upstreamChainId,blockNumber:fork.blockNumber,blockHash:fork.blockHash} };
  fs.mkdirSync(path.dirname(destination),{recursive:true});
  fs.writeFileSync(destination,JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  console.log(`Verified deposit-driven deployment and wrote ${destination}`);
  provider.destroy();
}
main().catch(fail);
