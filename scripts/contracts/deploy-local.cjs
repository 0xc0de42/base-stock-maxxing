'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { Contract, ContractFactory, getCreateAddress, getAddress } = require('ethers');
const { loadHardhat } = require('./hardhat-runtime.cjs');
const { BASE, hooksFor, definitionsFor, readNativePolicy } = require('./deployment-policy.cjs');
const { fork, connectFork, verifyFusion, showDevAccount, fail } = require('./base-fork.cjs');
const json = value => JSON.stringify(value, (_, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n';
const uint = (value, label) => { if (!/^\d+$/.test(String(value))) throw new Error(`${label} must be an unsigned integer string.`); return BigInt(value); };

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean' }, 'typed-routes': { type: 'boolean' }, venue: { type: 'string' }, verify: { type: 'boolean' },
    'launchpad-id': { type: 'string' }, 'max-supply': { type: 'string' }, 'add-usdt-router': { type: 'boolean' },
    'add-quick-buy-router': { type: 'boolean' }, manifest: { type: 'string' } } });
  if (values.help) {
    console.log('Pinned Anvil-only deployment: node scripts/contracts/deploy-local.cjs --venue clanker|bankr [--typed-routes] [--manifest receipt.json]\nBankr requires --launchpad-id REGISTERED_ID --max-supply RAW_UNITS. Native policy must permit Fusion; this script never registers or modifies a pad.\nExisting receipt file: --verify, --add-usdt-router, or --add-quick-buy-router. Explicit venue output: contracts/deployments/<venue>.local.json. The legacy invocation uses frontend/config/deployment.json. Import that file using the root importer.');
    return;
  }
  let venue = values.venue || 'clanker';
  if (!['clanker', 'bankr'].includes(venue)) throw new Error('Select clanker or bankr.');
  const destination = values.manifest ? path.resolve(values.manifest) : values.venue
    ? path.resolve(__dirname, '../../contracts/deployments', `${venue}.local.json`) : path.resolve(__dirname, '../../frontend/config/deployment.json');
  const addQuickBuy = values['add-quick-buy-router'];
  const extend = values['add-usdt-router'] || addQuickBuy;
  if (values['add-usdt-router'] && addQuickBuy) throw new Error('Choose one router to add.');
  if (values['typed-routes'] && (values.verify || extend)) throw new Error('--typed-routes applies to a fresh deployment.');
  if (values.verify && extend) throw new Error('Choose verification or router deployment.');
  const existing = (extend || values.verify) ? JSON.parse(fs.readFileSync(destination, 'utf8')) : undefined;
  if (existing && !values.venue) venue = existing.venue;
  if (!['clanker', 'bankr'].includes(venue) || (existing && existing.venue !== venue)) throw new Error('Manifest venue mismatch.');
  const routerField = addQuickBuy ? 'quickBuyRouter' : 'usdtRouter';
  if (extend && existing[routerField]) throw new Error(`This manifest already has a ${routerField}.`);
  if (!existing && fs.existsSync(destination)) throw new Error(`Deployment file exists at ${destination}. Preserve it before redeploying.`);

  // The loopback, Anvil identity, chain 31337, and exact fork hash checks happen
  // before accessing a signer or deploying anything. A public RPC is refused.
  const provider = await connectFork();
  try {
    const hre = loadHardhat();
    await hre.run('compile');
    const native = { ...BASE[venue], poolManager: BASE.poolManager };
    const settlementToken = fork.settlementToken, referenceFee = fork.referenceFee;
    const maxSupply = existing ? uint(existing.maxSupply, 'maxSupply') : venue === 'bankr' ? uint(values['max-supply'], '--max-supply') :
      await new Contract(native.factory, ['function launchSupply() view returns(uint256)'], provider).launchSupply();
    if (maxSupply < 1000n * 10n ** 18n || maxSupply > 10n ** 33n) throw new Error('maxSupply outside supported range.');
    const launchpadId = venue === 'bankr' ? uint(existing?.launchpadId ?? values['launchpad-id'], '--launchpad-id') : undefined;
    if (launchpadId !== undefined && launchpadId >= 2n ** 64n) throw new Error('launchpadId must fit uint64.');
    const block = await provider.getBlock('latest');
    const decimals = await new Contract(settlementToken, ['function decimals() view returns(uint8)'], provider).decimals({ blockTag: block.number });
    const policy = await readNativePolicy(provider, venue, settlementToken, maxSupply, launchpadId, decimals, block.number);
    const hooks = existing?.allowedHooks ?? (values.venue ? hooksFor() : [native.hook]);
    const executionVersion = existing?.executionVersion ?? (values['typed-routes'] ? 2 : undefined);
    for (const dependency of [...Object.values(native), ...hooks, settlementToken, BASE.v3Factory, ...(executionVersion === 2 ? [BASE.v3Router, BASE.weth] : [])]) {
      if (await provider.getCode(dependency, block.number) === '0x') throw new Error(`Missing native dependency at ${dependency} on this pinned fork.`);
    }
    if (!existing && policy.blockers.length) throw new Error(`Native launch policy blocks this deployment: ${policy.blockers.map(x => `${x.code}: ${x.message}`).join(' ')}`);
    if (policy.blockers.length) console.log('Existing infrastructure verification only; native launch blockers:', policy.blockers.map(x => x.code).join(', '));
    if (values.verify) { await verifyFusion(provider, existing, maxSupply); return; }
    if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new Error('Policy block changed. Retry on a stable local fork.');
    await showDevAccount(provider);
    const signer = await provider.getSigner(0);
    const deployer = await signer.getAddress();
    const nonce = await provider.getTransactionCount(deployer, 'pending');
    const receipts = [];
    async function deploy(name, args) {
      const expectedNonce = nonce + receipts.length;
      if (await provider.getTransactionCount(deployer, 'pending') !== expectedNonce) throw new Error('Local signer nonce changed; inspect partial deployments before retrying.');
      const artifact = await hre.artifacts.readArtifact(name);
      const contract = await new ContractFactory(artifact.abi, artifact.bytecode, signer).deploy(...args);
      const receipt = await contract.deploymentTransaction().wait();
      if (receipt.status !== 1 || getAddress(receipt.contractAddress) !== getCreateAddress({ from: deployer, nonce: expectedNonce })) throw new Error('Deployment failed or predicted address mismatch.');
      receipts.push({ contract: name, address: receipt.contractAddress, hash: receipt.hash,
        blockNumber: receipt.blockNumber, blockHash: receipt.blockHash });
      console.log(`${name} ${contract.target} (${receipt.hash})`);
      return contract.target;
    }
    if (extend) {
      await verifyFusion(provider, existing, maxSupply);
      existing[routerField] = addQuickBuy ? await deploy('FusionQuickBuyRouter', []) : await deploy('FusionUsdtRouter', [existing.contracts.factory]);
      existing[routerField + 'Receipt'] = receipts[0];
      await verifyFusion(provider, existing, maxSupply);
      const temporary = `${destination}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, json(existing), { flag: 'wx' }); fs.renameSync(temporary, destination);
      console.log(`Updated ${destination}. Reimport this venue with --replace.`); return;
    }
    const labels = ['inventory', 'executor', 'guard', 'adapter', 'implementation', 'factory'];
    const contracts = Object.fromEntries(labels.map((label, i) => [label, getCreateAddress({ from: deployer, nonce: nonce + i })]));
    const definitions = definitionsFor(venue, contracts, native, settlementToken, maxSupply, referenceFee, hooks, launchpadId, { usdt: true, quickBuy: true }, executionVersion);
    const manifest = { schemaVersion: 1, status: 'partially deployed', venue, chainId: fork.chainId,
      executionVersion, settlementToken, maxSupply, contracts, native, allowedHooks: hooks, referenceFee, launchpadId,
      fork: { chainId: fork.upstreamChainId, blockNumber: fork.blockNumber, blockHash: fork.blockHash },
      launchReadiness: { ...policy, requiresNativeLaunchPlan: true, fullLaunchSimulation: false }, receipts: [] };
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    for (const [label, name, args] of definitions) {
      const deployed = await deploy(name, args);
      const record = receipts.at(-1);
      if (labels.includes(label)) manifest.receipts.push(record);
      else { manifest[label] = deployed; manifest[label + 'Receipt'] = record; }
      manifest.deploymentBlock = receipts[0].blockNumber;
      fs.writeFileSync(destination, json(manifest));
    }
    await verifyFusion(provider, manifest, maxSupply);
    manifest.status = 'deployed';
    fs.writeFileSync(destination, json(manifest));
    console.log(`Wrote ${destination}. From project root: npm run import:deployment -- ${destination}`);
  } finally { provider.destroy(); }
}
if (require.main === module) main().catch(fail);
module.exports = { main };
