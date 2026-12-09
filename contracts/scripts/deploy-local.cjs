'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { ContractFactory } = require('ethers');
const { fork, connectFork, verifyNative, verifyFusion, showDevAccount, fail } = require('./base-fork.cjs');

async function main() {
  const { values } = parseArgs({ options: { verify: { type: 'boolean' }, 'add-usdt-router': { type: 'boolean' }, 'add-quick-buy-router': { type: 'boolean' }, manifest: { type: 'string' } } });
  const destination = values.manifest
    ? path.resolve(values.manifest) : path.resolve(__dirname, '../../frontend/config/deployment.json');
  const addQuickBuy = values['add-quick-buy-router'];
  const extend = values['add-usdt-router'] || addQuickBuy;
  if (values['add-usdt-router'] && addQuickBuy) throw new Error('Choose one router to add.');
  if (values.verify && extend) throw new Error('Choose verification or router deployment.');
  const existing = extend ? JSON.parse(fs.readFileSync(destination, 'utf8')) : undefined;
  const routerField = addQuickBuy ? 'quickBuyRouter' : 'usdtRouter';
  if (extend && existing[routerField]) throw new Error(`This manifest already has a ${routerField}.`);
  if (!values.verify && !extend && fs.existsSync(destination)) {
    throw new Error(`Deployment configuration already exists at ${destination}. Preserve it before redeploying.`);
  }
  const provider = await connectFork();
  const maxSupply = await verifyNative(provider);
  await showDevAccount(provider);
  if (values.verify) {
    await verifyFusion(provider, JSON.parse(fs.readFileSync(destination, 'utf8')), maxSupply);
    return;
  }

  const signer = await provider.getSigner(0);
  const { native, settlementToken, referenceFactory, referenceFee } = fork;
  const receipts = [];
  async function deploy(name, args) {
    const artifact = require('../dist/' + name + '.json');
    const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
    const receipt = await contract.deploymentTransaction().wait();
    receipts.push({
      contract: name, address: receipt.contractAddress, hash: receipt.hash,
      blockNumber: receipt.blockNumber, blockHash: receipt.blockHash
    });
    console.log(`${name} ${contract.target} (${receipt.hash})`);
    return contract.target;
  }

  if (extend) {
    await verifyFusion(provider, existing, maxSupply);
    existing[routerField] = addQuickBuy ? await deploy('FusionQuickBuyRouter', []) : await deploy('FusionUsdtRouter', [existing.contracts.factory]);
    existing[routerField + 'Receipt'] = receipts[0];
    await verifyFusion(provider, existing, maxSupply);
    const temporary = destination + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(existing, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, destination);
    console.log(`Updated ${destination}`);
    return;
  }

  const inventory = await deploy('FusionInventory', [native.poolManager]);
  const executor = await deploy('V4Executor', [native.poolManager, [native.hook]]);
  const guard = await deploy('V3TwapGuard', [referenceFactory, referenceFee]);
  const adapter = await deploy('FusionClankerAdapter', [native.factory, native.buyAdapter]);
  const implementation = await deploy('FusionVault', [settlementToken, maxSupply, adapter, executor, guard, inventory]);
  const factory = await deploy('FusionClankerFactory', [implementation]);
  const usdtRouter = await deploy('FusionUsdtRouter', [factory]);
  const usdtRouterReceipt = receipts.pop();
  const quickBuyRouter = await deploy('FusionQuickBuyRouter', []);
  const quickBuyRouterReceipt = receipts.pop();
  const manifest = {
    schemaVersion: 1, status: 'deployed', venue: 'clanker', chainId: fork.chainId, deploymentBlock: receipts[0].blockNumber,
    settlementToken, maxSupply: maxSupply.toString(), contracts: { inventory, executor, guard, adapter, implementation, factory },
    usdtRouter, usdtRouterReceipt, quickBuyRouter, quickBuyRouterReceipt, native, allowedHooks: [native.hook], referenceFee, receipts,
    fork: { chainId: fork.upstreamChainId, blockNumber: fork.blockNumber, blockHash: fork.blockHash }
  };
  await verifyFusion(provider, manifest, maxSupply);
  fs.writeFileSync(destination, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  console.log(`Wrote ${destination}`);
}

main().catch(fail);
