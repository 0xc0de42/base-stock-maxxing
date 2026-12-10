#!/usr/bin/env node
'use strict';
// Imports receipt metadata; the live app verifies on-chain wiring. No RPC, signer or key.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const root = path.resolve(__dirname, '../..');
const VENUES = ['clanker', 'bankr'];
const isHash = value => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value);
function address(value) {
  if (typeof value !== 'string' || !/^0x[\da-f]{40}$/i.test(value) || /^0x0{40}$/i.test(value)) throw new Error('Deployment contains an invalid or placeholder address.');
  return value;
}
function normalizeDeployment(input) {
  const venue = input?.venue;
  if (!VENUES.includes(venue)) throw new Error('Deployment must explicitly select venue clanker or bankr.');
  if (input.status !== 'deployed') throw new Error('Import requires status=deployed with recorded receipts. An unsigned plan is not a live deployment.');
  if (![8453, 31337].includes(input.chainId)) throw new Error('Unsupported chain.');
  if (input.executionEnabled !== undefined && typeof input.executionEnabled !== 'boolean') throw new Error('executionEnabled must be an explicit boolean.');
  if (typeof input.maxSupply !== 'string' || !/^\d+$/.test(input.maxSupply) || BigInt(input.maxSupply) === 0n) throw new Error('Invalid fixed share supply.');
  if (input.executionVersion !== undefined && input.executionVersion !== 2) throw new Error('Unsupported execution version.');
  const expected = { inventory: 'FusionInventory', executor: input.executionVersion === 2 ? 'FusionExecutor' : 'V4Executor', guard: 'V3TwapGuard',
    adapter: venue === 'clanker' ? 'FusionClankerAdapter' : 'FusionBankrAdapter', implementation: 'FusionVault',
    factory: venue === 'clanker' ? 'FusionClankerFactory' : 'FusionBankrFactory' };
  const contracts = Object.fromEntries(Object.keys(expected).map(key => [key, address(input.contracts?.[key])]));
  if (new Set(Object.values(contracts).map(x => x.toLowerCase())).size !== 6) throw new Error('Core deployment addresses must be distinct.');
  if (!Array.isArray(input.receipts) || input.receipts.length !== 6) throw new Error('Six core infrastructure deployment receipts are required.');
  function receipt(record, contract, deployed) {
    if (!record || record.contract !== contract || record.address?.toLowerCase() !== deployed.toLowerCase()
      || !Number.isSafeInteger(record.blockNumber) || record.blockNumber < 0 || !isHash(record.hash) || !isHash(record.blockHash)) {
      throw new Error(`A valid ${contract} deployment receipt is required.`);
    }
  }
  for (const [key, deployed] of Object.entries(contracts)) receipt(input.receipts.find(row => row.address?.toLowerCase() === deployed.toLowerCase()), expected[key], deployed);
  function optionalRouter(key, contract) {
    if (input[key] === undefined) return undefined;
    const deployed = address(input[key]); receipt(input[key + 'Receipt'], contract, deployed); return deployed;
  }
  const usdtRouter = optionalRouter('usdtRouter', 'FusionUsdtRouter');
  const quickBuyRouter = optionalRouter('quickBuyRouter', 'FusionQuickBuyRouter');
  const native = {};
  for (const key of ['factory', 'hook', 'ledger', 'settings', 'registry', 'poolManager', 'manager', 'buyAdapter', 'feeEscrow', 'escrow']) {
    if (input.native?.[key]) native[key] = address(input.native[key]);
  }
  for (const key of (venue === 'clanker' ? ['factory', 'hook', 'poolManager', 'buyAdapter', 'feeEscrow'] : ['factory', 'hook', 'poolManager', 'ledger', 'settings', 'registry'])) {
    if (!native[key]) throw new Error(`Missing native ${venue} ${key}.`);
  }
  if (venue === 'bankr' && ((!/^\d+$/.test(String(input.launchpadId)))
    || (typeof input.launchpadId !== 'string' && !(typeof input.launchpadId === 'number' && Number.isSafeInteger(input.launchpadId))))) throw new Error('Bankr launchpadId must be an unsigned integer string or safe integer.');
  if (venue === 'bankr' && BigInt(input.launchpadId) >= 2n ** 64n) throw new Error('Bankr launchpadId must fit uint64.');
  if (!Array.isArray(input.allowedHooks) || !input.allowedHooks.some(hook => typeof hook === 'string' && hook.toLowerCase() === native.hook.toLowerCase())) throw new Error('Native hook must be explicitly listed in the deployment allowlist.');
  if (input.assets !== undefined && !Array.isArray(input.assets)) throw new Error('assets must be an array.');
  return { schemaVersion: 1, venue, chainId: input.chainId, settlementToken: address(input.settlementToken),
    ...(input.executionVersion === 2 && { executionVersion: 2 }),
    executionEnabled: input.executionEnabled,
    maxSupply: input.maxSupply, deploymentBlock: Math.min(...input.receipts.map(row => row.blockNumber)), contracts,
    usdtRouter, quickBuyRouter, native, allowedHooks: input.allowedHooks.map(address), referenceFee: input.referenceFee,
    launchpadId: venue === 'bankr' ? String(input.launchpadId) : undefined, assets: input.assets || [] };
}
function mergeDeployment(existing, deployment, { replace = false, makeDefault = false } = {}) {
  if (existing && (existing.schemaVersion !== 2 || !existing.deployments || typeof existing.deployments !== 'object'
    || Array.isArray(existing.deployments) || !VENUES.includes(existing.defaultVenue))) throw new Error('Existing deployments.json is not a supported schemaVersion 2 bundle.');
  const deployments = { ...(existing?.deployments || {}) };
  if (Object.keys(deployments).some(venue => !VENUES.includes(venue))) throw new Error('Unknown venue in the existing bundle.');
  if (deployments[deployment.venue] && !replace) throw new Error(`Venue ${deployment.venue} is already configured. Review it and pass --replace to replace only that venue.`);
  for (const [venue, current] of Object.entries(deployments)) {
    if (venue === deployment.venue) continue;
    if (current.venue !== venue || current.chainId !== deployment.chainId) throw new Error('Both active deployments must use the same chain. Use --out for a separate standalone configuration.');
    if (current.contracts?.factory?.toLowerCase() === deployment.contracts.factory.toLowerCase()) throw new Error('Each venue requires its own factory.');
    if (String(current.settlementToken).toLowerCase() !== deployment.settlementToken.toLowerCase()) throw new Error('Both active deployments must use the same settlement token. Use --out for a separate standalone configuration.');
  }
  deployments[deployment.venue] = deployment;
  const defaultVenue = makeDefault ? deployment.venue : existing?.defaultVenue ?? deployment.venue;
  if (!deployments[defaultVenue]) throw new Error('The selected default venue has no deployment.');
  return { schemaVersion: 2, defaultVenue, deployments };
}
function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    out: { type: 'string' }, replace: { type: 'boolean' }, default: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Usage: npm run import:deployment -- completed-deployment.json [--replace] [--default] [--out reviewed-bundle.json]\nMerges confirmed native venues in frontend/config/deployment.json. Both venues must share chain and settlement. --replace replaces that venue only; --default makes it the selected venue. No RPC or broadcast.'); return;
  }
  if (positionals.length !== 1) throw new Error('Supply one completed deployment JSON; use --help.');
  const deployment = normalizeDeployment(JSON.parse(fs.readFileSync(path.resolve(positionals[0]), 'utf8')));
  const configDir = path.join(root, 'frontend', 'config');
  const active = path.join(configDir, 'deployment.json'), alternate = path.join(configDir, 'deployments.json');
  const destination = values.out ? path.resolve(values.out) : !fs.existsSync(active) && fs.existsSync(alternate) ? alternate : active;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  // Serialize read-modify-rename so simultaneous imports cannot drop another venue.
  const lock = destination + '.lock';
  let handle;
  try { handle = fs.openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another deployment import holds ' + lock + '. Retry once it completes.');
    throw error;
  }
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    let existing = fs.existsSync(destination) ? JSON.parse(fs.readFileSync(destination, 'utf8')) : undefined;
    if (existing && 'issuanceModel' in existing) {
      if (!values.replace) throw new Error('Deposit model currently selected. Use --out for a separate configuration or --replace to select native venues.');
      existing = undefined;
    } else if (existing && VENUES.includes(existing.venue)) {
      existing = { schemaVersion: 2, defaultVenue: existing.venue, deployments: { [existing.venue]: existing } };
    }
    const bundle = mergeDeployment(existing, deployment, { replace: values.replace, makeDefault: values.default });
    const single = Object.keys(bundle.deployments).length === 1 && !values.out && destination === active;
    fs.writeFileSync(temporary, JSON.stringify(single ? deployment : bundle, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true }); fs.closeSync(handle); fs.unlinkSync(lock);
  }
  console.log(`Configured ${deployment.venue} in ${destination}.`);

}
if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { normalizeDeployment, mergeDeployment, main };
