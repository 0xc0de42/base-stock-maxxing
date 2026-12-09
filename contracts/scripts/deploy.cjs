#!/usr/bin/env node
'use strict';
// Generates unsigned deployment transactions by default. Broadcast is an explicit
// operator action and requires a matching DEPLOYER_PRIVATE_KEY in the environment.
const fs = require('node:fs');
const path = require('node:path');
const ethers = require('ethers');
const hre = require('hardhat');
const pkg = require('../package.json');

const BASE = {
  poolManager: '0x498581fF718922c3f8e6A244956aF099B2652b2b',
  v3Factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
  v3Router: '0x2626664c2603336E57B271c5C0b26F421741e481',
  weth: '0x4200000000000000000000000000000000000006',
  clanker: {factory: '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0',
    hook: '0x5E320eA6278107968C119942E57d876c5F922AcC',
    buyAdapter: '0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544',
    feeEscrow: '0x5dd237d1f716C65426CCd2FAe82B95109825FA61'},
  bankr: {factory: '0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E',
    hook: '0xf8Df392d399aF9c1235B02e5df8c56fEdb7978Cc',
    ledger: '0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7',
    settings: '0xdaaee43D50D7b081C6b990eD362E2d4cFc56e1aa',
    registry: '0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80'}
};
const stringify = x => JSON.stringify(x, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2) + '\n';
function arg(name) { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; }
function save(file, value) {fs.mkdirSync(path.dirname(path.resolve(file)), {recursive:true}); fs.writeFileSync(file, stringify(value));}
function uint(value, name) {
  if (!((typeof value === 'string' && /^\d+$/.test(value)) ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0))) {
    throw new Error(`${name} must be an unsigned decimal string or a safe nonnegative integer.`);
  }
  return BigInt(value);
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log('Usage: node scripts/deploy.cjs --config config/deploy.example.json [--out deployment-plan.json] [--broadcast]\n' +
      'Required: BASE_RPC_URL and config.deployer. Default: read-only unsigned plan.\n' +
      '--broadcast additionally requires DEPLOYER_PRIVATE_KEY matching config.deployer.\n' +
      'Only Base (8453); the script deploys infrastructure, never launches tokens or moves portfolio backing.');
    return;
  }
  const file = arg('--config');
  if (!file) throw new Error('Supply --config; see --help.');
  const output = arg('--out') || 'deployment-plan.json';
  if (fs.existsSync(output)) throw new Error('Output already exists. Preserve any previous or partial deployment record and choose a new --out path.');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (c.executionVersion !== undefined && c.executionVersion !== 2) throw new Error('Unsupported executionVersion; omit for legacy V4 or use 2 for typed V3/V4 routes.');
  const typedRoutes = c.executionVersion === 2;
  if (!['clanker', 'bankr'].includes(c.venue) || (pkg.fusionVenue && c.venue !== pkg.fusionVenue)) throw new Error('Wrong venue for this package.');
  if (!process.env.BASE_RPC_URL) throw new Error('BASE_RPC_URL is required.');
  // Rebuild changed sources with the pinned local compiler before encoding any
  // deployment. Never silently deploy bytecode left over from an earlier edit.
  await hre.run('compile');
  const provider = new ethers.JsonRpcProvider(process.env.BASE_RPC_URL);
  if ((await provider.getNetwork()).chainId !== 8453n) throw new Error('This deployment command is for Base chain 8453 only.');
  const deployer = ethers.getAddress(c.deployer);
  const settlementToken = ethers.getAddress(c.settlementToken);
  const cap = uint(c.maxSupply, 'maxSupply');
  uint(c.referenceFee, 'referenceFee');
  if (cap < 1000n * 10n**18n || cap > 10n**33n) throw new Error('maxSupply outside supported range.');
  const native = {...BASE[c.venue], poolManager: BASE.poolManager};
  const hooks = [native.hook, ...(c.additionalAllowedHooks || []).map(ethers.getAddress)];
  if (new Set(hooks.map(x=>x.toLowerCase())).size !== hooks.length) throw new Error('Duplicate allowed hook.');
  const block = await provider.getBlock('latest');
  const at = {blockTag: block.number};
  const addresses = [...new Set([settlementToken, BASE.poolManager, BASE.v3Factory, ...(typedRoutes ? [BASE.v3Router, BASE.weth] : []), ...Object.values(native), ...hooks])];
  const code = await Promise.all(addresses.map(async a => [a, await provider.getCode(a, block.number)]));
  for (const [a, value] of code) if (value === '0x') throw new Error(`Missing deployed code at ${a}`);
  const quote = new ethers.Contract(settlementToken, ['function decimals() view returns(uint8)'], provider);
  const quoteDecimals = Number(await quote.decimals(at));
  if (quoteDecimals > 18) throw new Error('Quote must have <=18 decimals and exact ordinary ERC20 transfers.');
  const v3 = new ethers.Contract(BASE.v3Factory, ['function feeAmountTickSpacing(uint24) view returns(int24)'], provider);
  if (await v3.feeAmountTickSpacing(c.referenceFee, at) <= 0n) throw new Error('Unsupported v3 reference fee tier.');
  if (c.venue === 'clanker') {
    const f = new ethers.Contract(native.factory, ['function launchSupply() view returns(uint256)'], provider);
    if (await f.launchSupply(at) !== cap) throw new Error('maxSupply differs from the current native Clanker launch supply.');
  } else if (c.launchpadId === undefined || uint(c.launchpadId, 'launchpadId') >= 2n**64n) {
    throw new Error('Bankr launchpadId is required and must fit uint64. Its registration/configuration is separate.');
  }
  const nonce = await provider.getTransactionCount(deployer, 'pending');
  const labels = ['inventory', 'executor', 'guard', 'adapter', 'implementation', 'factory'];
  const contracts = Object.fromEntries(labels.map((label, i) => [label, ethers.getCreateAddress({from:deployer, nonce:nonce+i})]));
  const prefix = c.venue === 'clanker' ? 'FusionClanker' : 'FusionBankr';
  const definitions = [
    ['FusionInventory', [BASE.poolManager]],
    typedRoutes ? ['FusionExecutor', [BASE.poolManager, hooks, BASE.v3Factory, BASE.v3Router, BASE.weth]] : ['V4Executor', [BASE.poolManager, hooks]],
    ['V3TwapGuard', [BASE.v3Factory, c.referenceFee]],
    [prefix + 'Adapter', c.venue === 'clanker' ? [native.factory, native.buyAdapter] : [contracts.factory, native.factory, c.launchpadId]],
    ['FusionVault', [settlementToken, cap, contracts.adapter, contracts.executor, contracts.guard, contracts.inventory]],
    [prefix + 'Factory', [contracts.implementation]]
  ];
  if (c.venue === 'clanker') definitions.push(['FusionQuickBuyRouter', []]);
  const transactions = [];
  for (let i = 0; i < definitions.length; ++i) {
    const [name, args] = definitions[i];
    const artifact = await hre.artifacts.readArtifact(name);
    const cf = new ethers.ContractFactory(artifact.abi, artifact.bytecode);
    const tx = await cf.getDeployTransaction(...args);
    if (ethers.getBytes(tx.data).length > 49152) throw new Error(`Complete init code too large: ${name}`);
    const label = labels[i] ?? 'quickBuyRouter';
    transactions.push({label, contract:name, predictedAddress:ethers.getCreateAddress({from:deployer, nonce:nonce+i}), constructorArguments:args,
      transaction:{from:deployer, chainId:8453, nonce:nonce+i, value:'0', data:tx.data}});
  }
  const manifest = {schemaVersion:1, venue:c.venue, chainId:8453, deployer, startingNonce:nonce,
    ...(typedRoutes ? {executionVersion:2} : {}),
    settlementToken, quoteDecimals, maxSupply:cap, referenceFee:c.referenceFee,
    launchpadId:c.venue === 'bankr' ? c.launchpadId : undefined,
    contracts, quickBuyRouter:transactions.find(item => item.label === 'quickBuyRouter')?.predictedAddress, native, allowedHooks:hooks,
    block:{number:block.number, hash:block.hash, timestamp:block.timestamp},
    status:'unsigned; predicted addresses only; no deployment',
    warning:'Use the exact nonce order. Bankr adapter permanently binds the predicted factory. A different transaction from this deployer invalidates this plan.',
    codeHashes:Object.fromEntries(code.map(([a, v])=>[a, ethers.keccak256(v)])), transactions};
  save(output, manifest);
  console.log(`Saved ${c.venue} deployment plan for ${deployer}: ${transactions.length} transactions, nonces ${nonce}–${nonce+transactions.length-1}.`);
  if (!process.argv.includes('--broadcast')) return;
  if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error('--broadcast requires DEPLOYER_PRIVATE_KEY. Unsigned plan was saved.');
  const wallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  if (wallet.address !== deployer) throw new Error('Private key does not match configured deployer.');
  const receipts = [];
  // Check nonce immediately before every broadcast. Do not run concurrent
  // transactions from this EOA: all immutable address links depend on this order.
  for (const item of transactions) {
    if (await provider.getTransactionCount(deployer, 'pending') !== item.transaction.nonce) throw new Error('Nonce changed; stop and inspect partial-deployment receipt file.');
    const tx = await wallet.sendTransaction(item.transaction);
    manifest.status = 'partially deployed; transaction pending';
    manifest.pendingTransaction = {contract:item.contract, hash:tx.hash, nonce:item.transaction.nonce};
    manifest.receipts = receipts;
    save(output, manifest);
    console.log(`${item.contract}: submitted ${tx.hash}`);
    const receipt = await tx.wait();
    if (receipt.status !== 1 || !receipt.contractAddress || ethers.getAddress(receipt.contractAddress) !== item.predictedAddress) throw new Error('Deployment failed or address mismatch.');
    const confirmed = {contract:item.contract, address:receipt.contractAddress, hash:receipt.hash, blockNumber:receipt.blockNumber, blockHash:receipt.blockHash, gasUsed:receipt.gasUsed.toString()};
    if (item.label === 'quickBuyRouter') manifest.quickBuyRouterReceipt = confirmed;
    else receipts.push(confirmed);
    manifest.status = item === transactions.at(-1) ? 'deployed' : 'partially deployed';
    delete manifest.pendingTransaction;
    manifest.receipts = receipts;
    save(output, manifest);
  }
  const factory = new ethers.Contract(contracts.factory, (await hre.artifacts.readArtifact(prefix+'Factory')).abi, provider);
  if (await factory.implementation() !== contracts.implementation || await factory.launchAdapter() !== contracts.adapter) throw new Error('Post-deployment binding mismatch.');
  console.log('All six infrastructure contracts deployed and factory bindings checked. No portfolio was launched.');
}
main().catch(e => {console.error(e.shortMessage || e.message); process.exitCode = 1;});
