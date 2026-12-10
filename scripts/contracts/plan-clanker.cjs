#!/usr/bin/env node
'use strict';

// Read-only: this file never creates a signer, requests a private key, approves
// a token or submits a transaction. Even --simulate uses only eth_call.
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const SCALE = 100_000_000n;
const MAX128 = (1n << 128n) - 1n;
const MAX64 = (1n << 64n) - 1n;
const OPTIONS_TYPE = 'tuple(uint8 version,uint32 buyTaxRate,uint32 sellTaxRate,uint32 dividendAllocationShare,uint256 minimumDividendHolding,uint64 expectedConfigVersion,uint64 expectedQuoteRevision,int24 expectedStartTick,bool antiSnipeEnabled,bool metadataEditable)';
const BASE = Object.freeze({
  factory: '0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0',
  hook: '0x5E320eA6278107968C119942E57d876c5F922AcC',
  escrow: '0x5dd237d1f716C65426CCd2FAe82B95109825FA61',
  manager: '0x498581fF718922c3f8e6A244956aF099B2652b2b',
  buyAdapter: '0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544'
});
const ERC20_ABI = ['function decimals() view returns(uint8)', 'function symbol() view returns(string)',
  'function balanceOf(address) view returns(uint256)', 'function allowance(address,address) view returns(uint256)'];
const HELP = `Read-only Clanker v5 launch planning (no signing or broadcasting)

  node scripts/contracts/plan-clanker.cjs --config launch.json --manifest deployment.json --out plan.json
  node scripts/contracts/plan-clanker.cjs --help

RPC: --rpc URL or BASE_RPC_URL. Only Base is a production target.
Required launch inputs: creator, name, symbol, seedShares, minCreatorShares,
quoteBudget, options.buyTaxRate and options.sellTaxRate. Amounts are raw-unit
decimal strings. Rates use 100000000 = 100%, not basis points.
The deployed Fusion factory comes from config.factory, --factory, or
manifest.contracts.factory. The quote token and cap are read from that factory.

Flags:
  --config FILE             JSON launch inputs (see docs/CLANKER.md)
  --manifest FILE           Generic deployment manifest
  --factory ADDRESS         Override deployed Fusion factory
  --creator ADDRESS         Creator / future transaction sender
  --name TEXT --symbol TEXT --metadata-uri URI
  --seed-shares RAW --min-creator-shares RAW --quote-budget RAW
  --buy-tax-rate RAW --sell-tax-rate RAW
  --dividend-allocation-share RAW --minimum-dividend-holding RAW
  --anti-snipe               Enable native opening surcharge (default false)
  --metadata-editable        Native metadata flag (default false)
  --salt BYTES32             Validate an existing salt instead of mining
  --start-nonce INTEGER      First salt candidate (default 0)
  --max-iterations INTEGER   Mining limit (default 1048576, maximum 10000000)
  --deadline UNIX_SECONDS    Absolute deadline; otherwise snapshot time + 1800
  --valid-for SECONDS        Relative deadline, when no absolute one is given
  --block NUMBER            Pin every on-chain read to this block; default latest
  --simulate                eth_call the complete launch if basket/revenue exist
  --out FILE                Write JSON plan (otherwise stdout)
  --rpc URL                 Override BASE_RPC_URL; never included in output

The planner does not estimate sufficient native purchase funding. A successful
full eth_call is required to validate the specified budget at the chosen block.
All plans must be refreshed before execution. --help needs no RPC or artifacts.
`;

function invariant(ok, message) { if (!ok) throw new Error(message); }
function same(a, b) { return String(a).toLowerCase() === String(b).toLowerCase(); }
function address(value, label) {
  invariant(typeof value === 'string' && ethers.isAddress(value), `${label} must be an address`);
  const result = ethers.getAddress(value);
  invariant(result !== ethers.ZeroAddress, `${label} must not be zero`);
  return result;
}
function uint(value, label, max = ethers.MaxUint256) {
  invariant((typeof value === 'string' && /^\d+$/.test(value)) ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) || typeof value === 'bigint',
  `${label} must be an unsigned raw-unit integer (use a decimal string)`);
  const n = BigInt(value);
  invariant(n >= 0n && n <= max, `${label} is out of range`);
  return n;
}
function boolean(value, label, fallback = false) {
  if (value === undefined) return fallback;
  invariant(typeof value === 'boolean', `${label} must be true or false`);
  return value;
}
function json(value) { return JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2) + '\n'; }
function encodeOptions(options) { return ethers.AbiCoder.defaultAbiCoder().encode([OPTIONS_TYPE], [options]); }
function vaultPredictor(factory, implementation, creator) {
  const initCodeHash = ethers.keccak256(ethers.concat([
    '0x3d602d80600a3d3981f3363d3d373d3d3d363d73', implementation, '0x5af43d82803e903d91602b57fd5bf3'
  ]));
  const creatorPrefix = ethers.zeroPadValue(creator, 32).slice(2);
  return userSalt => {
    const cloneSalt = ethers.keccak256(`0x${creatorPrefix}${userSalt.slice(2)}`);
    // Lowercase is intentional for cheap repeated mining; the final RPC
    // prediction is checksummed and verified against this exact result.
    const digest = ethers.keccak256(`0xff${factory.slice(2)}${cloneSalt.slice(2)}${initCodeHash.slice(2)}`);
    return `0x${digest.slice(-40)}`;
  };
}
function predictVaultLocal(factory, implementation, creator, userSalt) {
  return vaultPredictor(factory, implementation, creator)(userSalt);
}
function nativeCreatorSalt(vault, userSalt) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [vault, userSalt]));
}
function scopedSalt(adapter, vault, userSalt) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'],
    [adapter, nativeCreatorSalt(vault, userSalt)]));
}

async function mineSalt(adapter, deployer, initCodeHash, options = {}) {
  const start = uint(options.startNonce ?? 0n, 'startNonce');
  const maximum = Number(uint(options.maxIterations ?? 1_048_576, 'maxIterations', 10_000_000n));
  invariant(maximum > 0, 'maxIterations must be positive');
  invariant(typeof options.vaultForSalt === 'function', 'mineSalt requires the creator-specific vaultForSalt predictor');
  const prefix = ethers.zeroPadValue(adapter, 32).slice(2);
  for (let i = 0; i < maximum && start + BigInt(i) <= ethers.MaxUint256; i++) {
    const salt = ethers.toBeHex(start + BigInt(i), 32);
    const vault = options.vaultForSalt(salt);
    const creatorSalt = ethers.keccak256(`0x${ethers.zeroPadValue(vault, 32).slice(2)}${salt.slice(2)}`);
    const scope = ethers.keccak256(`0x${prefix}${creatorSalt.slice(2)}`);
    const hash = ethers.keccak256(ethers.concat(['0xff', deployer, scope, initCodeHash]));
    if (hash.endsWith('cccc')) {
      return { salt, vault: ethers.getAddress(vault), token: ethers.getAddress(`0x${hash.slice(-40)}`), attempts: i + 1 };
    }
    if ((i + 1) % 16_384 === 0) {
      options.onProgress?.(i + 1);
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  throw new Error(`No cccc salt found in ${maximum} attempts; increase maxIterations or startNonce`);
}

function feeBreakdown(totalRate, policy, dividendShare) {
  const tax = BigInt(totalRate);
  const p = policy.protocolFeeConfiguration;
  let protocolNumerator = 0n;
  if (tax !== 0n) {
    invariant(tax >= BigInt(p.minimumProtocolFeeRate), 'Ordinary fee is below the native positive protocol floor');
    protocolNumerator = tax * BigInt(p.protocolTaxShare);
    const min = BigInt(p.minimumProtocolFeeRate) * SCALE;
    const max = BigInt(p.maximumProtocolFeeRate) * SCALE;
    if (protocolNumerator < min) protocolNumerator = min;
    if (protocolNumerator > max) protocolNumerator = max;
  }
  const remainder = tax * SCALE - protocolNumerator;
  invariant(remainder >= 0n, 'Native protocol charge exceeds the ordinary total fee');
  const rates = {
    total: tax * SCALE * SCALE,
    protocol: protocolNumerator * SCALE,
    vault: remainder * (SCALE - BigInt(dividendShare)),
    holderDividends: remainder * BigInt(dividendShare)
  };
  return { denominator: SCALE ** 3n, numerators: rates,
    basisPoints: Object.fromEntries(Object.entries(rates).map(([k, v]) => [k, ethers.formatUnits(v, 20)])) };
}

function deriveEconomics(cap, seed, minimumCreator) {
  cap = BigInt(cap); seed = BigInt(seed); minimumCreator = BigInt(minimumCreator);
  invariant(cap > 0n && seed > 0n && seed <= cap, 'seedShares must be positive and no greater than maxSupply');
  invariant(minimumCreator > 0n && minimumCreator < seed, 'minCreatorShares must be positive and strictly below seedShares');
  const reserve = cap - seed;
  const minimumPurchase = reserve + minimumCreator;
  invariant(minimumPurchase <= MAX128, 'Required native launch-buy output exceeds uint128');
  return {
    maxSupply: cap, initialOutstandingShares: seed, unissuedInventory: reserve,
    minimumCreatorShares: minimumCreator, minimumPurchasedShares: minimumPurchase,
    maximumSharesRemainingOutsidePurchase: cap - minimumPurchase,
    minimumPurchasePercent: ethers.formatUnits(minimumPurchase * 1_000_000n / cap, 4),
    inventoryPercent: ethers.formatUnits(reserve * 1_000_000n / cap, 4),
    collateralDenominator: seed,
    actualCreatorSharesFormula: 'actualPurchasedShares - unissuedInventory',
    backingRule: 'All seedShares are collateralized, including pool-held and hook-held shares; inventory is unissued.',
    inventoryPurchaseCostIsAdditionalToCollateral: true,
    indicativeConstantProductCostToInitialFDVRatio: {
      numerator: minimumPurchase, denominator: cap - minimumPurchase,
      caveat: 'Illustration of reserve-acquisition pressure only, not a native v5 quote. Actual concentrated liquidity, fees and rounding require full simulation.'
    }
  };
}

function parseArgs(argv) {
  const values = new Set(['config', 'manifest', 'factory', 'creator', 'name', 'symbol', 'metadata-uri',
    'seed-shares', 'min-creator-shares', 'quote-budget', 'buy-tax-rate', 'sell-tax-rate',
    'dividend-allocation-share', 'minimum-dividend-holding', 'salt', 'start-nonce', 'max-iterations',
    'deadline', 'valid-for', 'block', 'out', 'rpc']);
  const flags = new Set(['help', 'simulate', 'anti-snipe', 'metadata-editable']);
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    invariant(argv[i].startsWith('--'), `Unexpected argument ${argv[i]}`);
    const key = argv[i].slice(2);
    invariant(values.has(key) || flags.has(key), `Unknown flag --${key}`);
    if (flags.has(key)) result[key] = true;
    else {
      invariant(i + 1 < argv.length && !argv[i + 1].startsWith('--'), `Missing value for --${key}`);
      result[key] = argv[++i];
    }
  }
  return result;
}

function mergeInputs(args, config) {
  const c = { ...config, options: { ...(config.options || {}) } };
  const fields = { factory: 'factory', creator: 'creator', name: 'name', symbol: 'symbol', 'metadata-uri': 'metadataURI',
    'seed-shares': 'seedShares', 'min-creator-shares': 'minCreatorShares', 'quote-budget': 'quoteBudget',
    salt: 'salt', 'start-nonce': 'saltStartNonce', 'max-iterations': 'maxSaltIterations', deadline: 'deadline',
    'valid-for': 'validForSeconds', block: 'blockTag', simulate: 'simulate' };
  const optionFields = { 'buy-tax-rate': 'buyTaxRate', 'sell-tax-rate': 'sellTaxRate',
    'dividend-allocation-share': 'dividendAllocationShare', 'minimum-dividend-holding': 'minimumDividendHolding',
    'anti-snipe': 'antiSnipeEnabled', 'metadata-editable': 'metadataEditable' };
  for (const [key, field] of Object.entries(fields)) if (args[key] !== undefined) c[field] = args[key];
  for (const [key, field] of Object.entries(optionFields)) if (args[key] !== undefined) c.options[field] = args[key];
  return c;
}

async function buildPlan({ provider, config: c, manifest = {}, artifactLoader, onProgress }) {
  const blocker = (code, message) => plan.blockers.push({ code, message });
  const warn = (code, message) => plan.warnings.push({ code, message });
  const optionNames = new Set(['version', 'buyTaxRate', 'sellTaxRate', 'dividendAllocationShare',
    'minimumDividendHolding', 'expectedConfigVersion', 'expectedQuoteRevision', 'expectedStartTick',
    'antiSnipeEnabled', 'metadataEditable']);
  const inputOptions = c.options || {};
  const configNames = new Set(['schemaVersion', 'venue', 'factory', 'creator', 'name', 'symbol', 'metadataURI',
    'maxSupply', 'seedShares', 'minCreatorShares', 'quoteBudget', 'deadline', 'validForSeconds', 'salt',
    'saltStartNonce', 'maxSaltIterations', 'blockTag', 'options', 'basket', 'revenue', 'mode', 'maxQuote', 'simulate']);
  for (const key of Object.keys(c)) invariant(configNames.has(key), `Unsupported launch config field ${key}`);
  for (const key of Object.keys(inputOptions)) invariant(optionNames.has(key), `Unsupported Clanker options field ${key}`);
  invariant(c.liquidityBps === undefined && c.lpBps === undefined && c.taxDuration === undefined &&
    c.dividendToken === undefined, 'Native v5 does not support custom LP allocation, tax expiry or an arbitrary dividend token');
  const factoryAddress = address(c.factory || manifest.contracts?.factory || manifest.factory, 'Fusion factory');
  const creator = address(c.creator, 'creator');
  invariant(typeof c.name === 'string' && c.name.length > 0, 'name is required');
  invariant(typeof c.symbol === 'string' && c.symbol.length > 0, 'symbol is required');
  const seed = uint(c.seedShares, 'seedShares');
  const minimumCreator = uint(c.minCreatorShares, 'minCreatorShares');
  const budget = uint(c.quoteBudget, 'quoteBudget', MAX128);
  invariant(budget > 0n, 'quoteBudget must be positive');
  const network = await provider.getNetwork();
  const requestedBlock = c.blockTag === undefined ? 'latest' : Number(uint(c.blockTag, 'blockTag', BigInt(Number.MAX_SAFE_INTEGER)));
  const block = await provider.getBlock(requestedBlock);
  invariant(block && block.hash, 'The requested block is unavailable');
  const at = { blockTag: block.number };
  const plan = { schemaVersion: 1, venue: 'clanker', readOnly: true, status: 'prepared-unverified',
    chainId: network.chainId, snapshot: { number: block.number, hash: block.hash, timestamp: block.timestamp },
    factory: factoryAddress, creator, blockers: [], warnings: [], strategyBlockers: [] };
  if (network.chainId !== 8453n) blocker('NOT_BASE', 'This snapshot is not Base mainnet; local mock plans cannot authorize a production launch.');
  if (manifest.venue && manifest.venue !== 'clanker') blocker('MANIFEST_VENUE', 'Deployment manifest is not for the Clanker system.');
  if (manifest.chainId !== undefined && BigInt(manifest.chainId) !== network.chainId) blocker('MANIFEST_CHAIN', 'Manifest chainId differs from the RPC chain.');
  invariant(await provider.getCode(factoryAddress, block.number) !== '0x', 'Fusion factory has no code at the pinned block');
  const load = async name => (await artifactLoader(name)).abi;
  const factory = new ethers.Contract(factoryAddress, await load('FusionFactory'), provider);
  const [implementation, quote, cap, adapterAddress, executorAddress] = await Promise.all([
    factory.implementation(at), factory.settlementToken(at), factory.maxSupply(at), factory.launchAdapter(at), factory.executor(at)
  ]);
  const adapter = new ethers.Contract(adapterAddress, await load('FusionClankerAdapter'), provider);
  const [nativeFactoryAddress, hook, escrow, buyAdapter, manager, venue] = await Promise.all([
    adapter.nativeFactory(at), adapter.nativeHook(at), adapter.nativeFeeEscrow(at), adapter.nativeBuyAdapter(at), adapter.poolManager(at), adapter.venue(at)
  ]);
  invariant(venue === ethers.encodeBytes32String('CLANKER_V5'), 'The selected Fusion factory does not use the Clanker v5 adapter');
  plan.contracts = { factory: factoryAddress, implementation, adapter: adapterAddress, executor: executorAddress };
  plan.settlementToken = quote;
  plan.native = { factory: nativeFactoryAddress, hook, feeEscrow: escrow, buyAdapter, poolManager: manager };
  for (const [key, value] of Object.entries(plan.contracts)) {
    if (manifest.contracts?.[key] && !same(value, manifest.contracts[key])) blocker('MANIFEST_ADDRESS', `Live ${key} differs from the deployment manifest.`);
  }
  if (manifest.settlementToken && !same(quote, manifest.settlementToken)) blocker('MANIFEST_QUOTE', 'Live settlement token differs from the manifest.');
  if (manifest.maxSupply !== undefined && BigInt(manifest.maxSupply) !== cap) blocker('MANIFEST_SUPPLY', 'Live maxSupply differs from the manifest.');
  if (c.maxSupply !== undefined && uint(c.maxSupply, 'maxSupply') !== cap) blocker('REQUESTED_SUPPLY', 'Requested maxSupply differs from the deployed Fusion cap.');
  if (network.chainId === 8453n) {
    for (const [key, live] of Object.entries({ factory: nativeFactoryAddress, hook, escrow, buyAdapter, manager })) {
      if (!same(live, BASE[key])) blocker('NATIVE_ADDRESS', `The ${key} address is not the reviewed canonical Base v5 deployment.`);
    }
  }
  const native = new ethers.Contract(nativeFactoryAddress, await load('IClankerV5Factory'), provider);
  const nativeHook = new ethers.Contract(hook, await load('IClankerV5Hook'), provider);
  const feeEscrow = new ethers.Contract(escrow, await load('IClankerFeeEscrow'), provider);
  const buyer = new ethers.Contract(buyAdapter, await load('IClankerLaunchBuyAdapter'), provider);
  const quoteToken = new ethers.Contract(quote, ERC20_ABI, provider);
  const [supply, configVersion, quoteInfo, quoteRevision, policy, fee, spacing, enabled, deployer,
    activeBuyer, factoryHook, factoryManager, hookFactory, hookManager, hookEscrow, hookBuyer,
    escrowHook, escrowManager, buyerFactory, buyerHook, buyerManager, decimals] = await Promise.all([
    native.launchSupply(at), native.configVersion(at), native.quoteConfig(quote, at), native.quoteRevision(quote, at),
    native.taxPolicy(at), native.nativeLaunchFee(at), native.tickSpacing(at), native.launchCreationEnabled(at),
    native.tokenDeployer(at), native.launchBuyAdapter(at), native.hook(at), native.poolManager(at),
    nativeHook.factory(at), nativeHook.poolManager(at), nativeHook.feeEscrow(at), nativeHook.launchBuyAdapter(at),
    feeEscrow.hook(at), feeEscrow.poolManager(at), buyer.factory(at), buyer.launchHook(at), buyer.poolManager(at), quoteToken.decimals(at)
  ]);
  if (supply !== cap) blocker('NATIVE_SUPPLY', 'The current native launch supply differs from the immutable Fusion cap.');
  if (!enabled) blocker('NATIVE_LAUNCH_DISABLED', 'Native launch creation is disabled at this block.');
  if (!quoteInfo.registered) blocker('QUOTE_UNREGISTERED', 'The Fusion settlement token is not a registered native quote.');
  if (decimals !== quoteInfo.quoteDecimals || decimals > 18n) blocker('QUOTE_DECIMALS', 'Quote decimals are inconsistent or unsupported.');
  if (spacing <= 0n) blocker('TICK_SPACING', 'Native tick spacing must be positive.');
  const wiring = [[activeBuyer, buyAdapter], [factoryHook, hook], [factoryManager, manager],
    [hookFactory, nativeFactoryAddress], [hookManager, manager], [hookEscrow, escrow], [hookBuyer, buyAdapter],
    [escrowHook, hook], [escrowManager, manager], [buyerFactory, nativeFactoryAddress], [buyerHook, hook], [buyerManager, manager]];
  if (wiring.some(([a, b]) => !same(a, b))) blocker('NATIVE_WIRING', 'Native reciprocal wiring changed; this adapter will fail closed.');
  const options = {
    version: Number(uint(inputOptions.version ?? 1, 'options.version', 255n)),
    buyTaxRate: uint(inputOptions.buyTaxRate, 'options.buyTaxRate', SCALE),
    sellTaxRate: uint(inputOptions.sellTaxRate, 'options.sellTaxRate', SCALE),
    dividendAllocationShare: uint(inputOptions.dividendAllocationShare ?? 0, 'options.dividendAllocationShare', SCALE),
    minimumDividendHolding: uint(inputOptions.minimumDividendHolding ?? 0, 'options.minimumDividendHolding'),
    expectedConfigVersion: uint(inputOptions.expectedConfigVersion ?? configVersion, 'expectedConfigVersion', MAX64),
    expectedQuoteRevision: uint(inputOptions.expectedQuoteRevision ?? quoteRevision, 'expectedQuoteRevision', MAX64),
    expectedStartTick: inputOptions.expectedStartTick ?? Number(quoteInfo.startTickToken0Frame),
    antiSnipeEnabled: boolean(inputOptions.antiSnipeEnabled, 'antiSnipeEnabled'),
    metadataEditable: boolean(inputOptions.metadataEditable, 'metadataEditable')
  };
  invariant(options.version === 1, 'Only options version 1 is supported');
  invariant(options.dividendAllocationShare < SCALE, 'Dividend allocation must leave a positive Fusion vault revenue share');
  invariant(Number.isInteger(options.expectedStartTick) && options.expectedStartTick >= -8_388_608 && options.expectedStartTick <= 8_388_607,
    'expectedStartTick must be an int24 JSON integer');
  const bounds = policy.taxFeeBounds;
  if (options.buyTaxRate < bounds.minimumBuyTaxRate || options.buyTaxRate > bounds.maximumBuyTaxRate ||
    options.sellTaxRate < bounds.minimumSellTaxRate || options.sellTaxRate > bounds.maximumSellTaxRate) blocker('TAX_BOUNDS', 'Requested ordinary taxes are outside the current native policy.');
  if (options.expectedConfigVersion !== configVersion || options.expectedQuoteRevision !== quoteRevision ||
    BigInt(options.expectedStartTick) !== quoteInfo.startTickToken0Frame) blocker('STALE_REQUEST', 'An explicitly supplied version, quote revision or initial tick differs from the pinned snapshot.');
  if (options.dividendAllocationShare === 0n && options.minimumDividendHolding !== 0n) blocker('DIVIDEND_MINIMUM', 'Disabled dividends require a zero minimum holding.');
  if (options.dividendAllocationShare !== 0n && (options.minimumDividendHolding < policy.minimumDividendHoldingRequirement || options.minimumDividendHolding > cap))
    blocker('DIVIDEND_MINIMUM', 'Minimum dividend holding is outside the current native requirement and supply bound.');
  if (options.antiSnipeEnabled && policy.antiSnipeConfiguration.windowSeconds === 0n) blocker('ANTI_SNIPE_DISABLED', 'Native policy does not admit the requested opening surcharge.');
  const ordinaryBuyFeeBps = (options.buyTaxRate + 9_999n) / 10_000n;
  if (ordinaryBuyFeeBps > 1_000n) blocker('FUSION_FEE_CAP', 'The common vault accepts an ordinary buy fee ceiling of at most 1000 basis points.');
  const relativeDeadline = uint(c.validForSeconds ?? 1_800, 'validForSeconds', MAX64);
  const deadline = c.deadline === undefined ? BigInt(block.timestamp) + relativeDeadline : uint(c.deadline, 'deadline', MAX64);
  if (deadline <= BigInt(block.timestamp) || deadline > MAX64) blocker('DEADLINE', 'Deadline is expired or outside the native uint64 range.');
  const economics = deriveEconomics(cap, seed, minimumCreator);
  const buyFees = feeBreakdown(options.buyTaxRate, policy, options.dividendAllocationShare);
  const sellFees = feeBreakdown(options.sellTaxRate, policy, options.dividendAllocationShare);
  if (buyFees.numerators.vault + buyFees.numerators.holderDividends === 0n &&
    sellFees.numerators.vault + sellFees.numerators.holderDividends === 0n) blocker('NO_ALLOCATION_REMAINDER', 'This adapter version requires a nonzero post-protocol remainder on at least one trading side.');
  plan.native.config = { launchSupply: supply, configVersion, quoteRevision, quoteRegistered: quoteInfo.registered,
    quoteDecimals: decimals, startTickToken0Frame: quoteInfo.startTickToken0Frame, tickSpacing: spacing,
    launchCreationEnabled: enabled, tokenDeployer: deployer, nativeLaunchFeeWei: fee,
    policy: {
      taxFeeBounds: { minimumBuyTaxRate: bounds.minimumBuyTaxRate, maximumBuyTaxRate: bounds.maximumBuyTaxRate,
        minimumSellTaxRate: bounds.minimumSellTaxRate, maximumSellTaxRate: bounds.maximumSellTaxRate },
      protocolFeeConfiguration: { protocolTaxShare: policy.protocolFeeConfiguration.protocolTaxShare,
        minimumProtocolFeeRate: policy.protocolFeeConfiguration.minimumProtocolFeeRate,
        maximumProtocolFeeRate: policy.protocolFeeConfiguration.maximumProtocolFeeRate,
        protocolFeeRecipient: policy.protocolFeeConfiguration.protocolFeeRecipient },
      antiSnipeConfiguration: { startTotalFeeRate: policy.antiSnipeConfiguration.startTotalFeeRate, windowSeconds: policy.antiSnipeConfiguration.windowSeconds },
      minimumDividendHoldingRequirement: policy.minimumDividendHoldingRequirement
    }
  };
  plan.optionsV5 = options;
  plan.economics = { ...economics, quoteBudgetRaw: budget, quoteBudgetDisplay: ethers.formatUnits(budget, decimals),
    requiredNativeLaunchFeeWei: fee, requiredNativeLaunchFeeETH: ethers.formatEther(fee),
    quoteBudgetIsSufficient: 'unverified', ordinaryBuyFeeCeilingBps: ordinaryBuyFeeBps, buyFees, sellFees };
  const launch = { name: c.name, symbol: c.symbol, metadataURI: c.metadataURI ?? '', salt: c.salt ?? ethers.ZeroHash,
    maxSupply: cap, seedShares: seed, minCreatorShares: minimumCreator, quoteBudget: budget, deadline,
    protocolData: encodeOptions(options) };
  invariant(ethers.isHexString(launch.salt, 32), 'salt must be 32 bytes');
  // Native token initcode currently does not contain the Fusion vault address.
  // Re-read it for the final vault after mining to detect any incompatible change.
  const provisionalVault = await factory.predictVault(creator, launch.salt, at);
  const [actualDeployer, initCodeHash] = await adapter.tokenAddressInputs(provisionalVault, quote, launch, at);
  if (!same(actualDeployer, deployer)) blocker('TOKEN_DEPLOYER', 'Adapter and native factory token deployer addresses differ.');
  let mined;
  if (c.salt !== undefined) {
    const localVault = predictVaultLocal(factoryAddress, implementation, creator, launch.salt);
    invariant(same(localVault, provisionalVault), 'Local clone prediction differs from the deployed Fusion factory');
    const token = ethers.getCreate2Address(actualDeployer, scopedSalt(adapterAddress, localVault, launch.salt), initCodeHash);
    mined = { salt: launch.salt, token, attempts: 0 };
    if (!token.toLowerCase().endsWith('cccc')) blocker('SALT_SUFFIX', 'Supplied salt does not produce the required cccc token suffix.');
  } else {
    mined = await mineSalt(adapterAddress, actualDeployer, initCodeHash, {
      startNonce: c.saltStartNonce, maxIterations: c.maxSaltIterations, onProgress,
      vaultForSalt: vaultPredictor(factoryAddress, implementation, creator)
    });
    launch.salt = mined.salt;
  }
  const vault = await factory.predictVault(creator, launch.salt, at);
  if (!same(vault, predictVaultLocal(factoryAddress, implementation, creator, launch.salt)))
    blocker('VAULT_PREDICTION', 'Local clone prediction differs from the deployed Fusion factory.');
  const [[finalDeployer, finalHash], finalToken, vaultCode, tokenCode] = await Promise.all([
    adapter.tokenAddressInputs(vault, quote, launch, at), adapter.predictToken(vault, quote, launch, at),
    provider.getCode(vault, block.number), provider.getCode(mined.token, block.number)
  ]);
  if (!same(finalDeployer, actualDeployer) || finalHash !== initCodeHash || !same(finalToken, mined.token))
    blocker('PREDICTION_CHANGED', 'Final vault-dependent initcode or native token prediction changed; do not use this salt.');
  if (vaultCode !== '0x') blocker('VAULT_EXISTS', 'Predicted Fusion vault already has deployed code.');
  if (tokenCode !== '0x') blocker('TOKEN_EXISTS', 'Predicted native token already has deployed code.');
  const saltRegistry = new ethers.Contract(nativeFactoryAddress, ['function isLaunchSaltUsed(bytes32) view returns(bool)'], provider);
  try {
    if (await saltRegistry.isLaunchSaltUsed(scopedSalt(adapterAddress, vault, launch.salt), at)) blocker('SALT_USED', 'The vault-specific adapter-scoped native launch salt was already consumed.');
  } catch {
    blocker('SALT_REGISTRY_UNAVAILABLE', 'Could not read the verified native salt registry at this block.');
  }
  const [currency0, currency1] = BigInt(mined.token) < BigInt(quote) ? [mined.token, quote] : [quote, mined.token];
  const pool = { currency0, currency1, fee: 0, tickSpacing: Number(spacing), hooks: hook };
  const poolId = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['address', 'address', 'uint24', 'int24', 'address'], [currency0, currency1, 0, spacing, hook]));
  plan.prediction = { vault, token: mined.token, nativeTokenDeployer: actualDeployer, initCodeHash,
    nativeCreatorSalt: nativeCreatorSalt(vault, launch.salt), nativeScopedSalt: scopedSalt(adapterAddress, vault, launch.salt),
    saltAttempts: mined.attempts, pool, poolId };
  plan.launchConfig = launch;
  warn('ADDITIONAL_PURCHASE_COST', 'quoteBudget buys the initial native reserve and creator allocation; it is additional to basket backing and may be prohibitively large.');
  warn('FRESH_SIMULATION_REQUIRED', 'The snapshot does not reserve state. Refresh this plan and simulate the exact transaction immediately before execution.');
  warn('NATIVE_LIMITS', 'Native v5 has no custom automatic liquidity recycling or tax expiry. Native holder dividends use the pool quote token only.');
  if (options.antiSnipeEnabled) warn('OPENING_SURCHARGE', 'Ordinary buyFeeBps excludes the opening surcharge. Retirement can revert during that window.');
  if (options.metadataEditable) warn('UNUSED_METADATA_RIGHTS', 'Native metadata rights are bound to the vault, which exposes no metadata-administration method. Prefer metadataEditable=false.');
  if (options.dividendAllocationShare !== 0n) warn('DIVIDEND_CUSTODY', 'Unissued shares must remain in PoolManager ERC6909 custody, which the native tracker mandatorily excludes; dividends may be redirected to protocol before any eligible holder exists.');
  if (economics.minimumPurchasedShares * 10n >= cap * 9n) warn('LARGE_RESERVE_PURCHASE', `The minimum purchase is ${economics.minimumPurchasePercent}% of total supply. Native concentrated-liquidity pricing must be simulated; a small nominal launch budget may be insufficient.`);

  const required = new Map([[quote.toLowerCase(), { token: quote, amount: budget }]]);
  let transaction;
  if (!c.basket || !c.revenue) {
    blocker('FULL_CREATION_INPUTS_MISSING', 'Provide basket and revenue to encode and simulate a complete Fusion creation transaction. LaunchConfig alone is not a funded launch.');
  } else {
    const b = c.basket;
    invariant(Array.isArray(b.assets) && b.assets.length >= 1 && b.assets.length <= 10 &&
      Array.isArray(b.amounts) && b.amounts.length === b.assets.length && Array.isArray(b.routes) && b.routes.length === b.assets.length,
    'basket requires 1–10 assets with matching amounts and routes arrays');
    const basket = { assets: b.assets.map((a, i) => address(a, `basket.assets[${i}]`)),
      amounts: b.amounts.map((a, i) => uint(a, `basket.amounts[${i}]`)), routes: b.routes };
    const mode = c.mode ?? 'inKind';
    invariant(mode === 'inKind' || mode === 'withQuote', 'mode must be inKind or withQuote');
    const typedRoutes = b.executionRoutes;
    if (typedRoutes) {
      invariant(mode === 'withQuote' && Array.isArray(typedRoutes) && typedRoutes.length === basket.assets.length, 'Typed routes require quote funding and matching assets');
      invariant(await factory.executionVersion(at) === 2n, 'Factory does not support typed execution routes');
    }
    const execution = new ethers.Contract(executorAddress, await load(typedRoutes ? 'IFusionExecutionV2' : 'IFusionExecution'), provider);
    for (let i = 0; i < basket.assets.length; i++) {
      const asset = basket.assets[i];
      invariant(basket.amounts[i] > 0n, 'Every basket amount must be positive');
      invariant(i === 0 || BigInt(asset) > BigInt(basket.assets[i - 1]), 'Basket assets must be strictly sorted by address');
      invariant(!same(asset, mined.token), 'The native Fusion token cannot be its own basket constituent');
      invariant(Array.isArray(basket.routes[i]), 'Each basket route must be an array of PoolKey structs');
      const erc20 = new ethers.Contract(asset, ERC20_ABI, provider);
      if (await erc20.decimals(at) > 18n) blocker('BASKET_DECIMALS', `Basket token ${asset} exceeds 18 decimals.`);
      if (typedRoutes) {
        try { await execution.validateTypedRoute(typedRoutes[i], quote, asset, at); }
        catch { blocker('BASKET_ROUTE', `The immutable executor rejects the typed route for ${asset}.`); }
      } else if (same(asset, quote)) invariant(basket.routes[i].length === 0, 'Settlement token must have an empty basket route');
      else if (basket.routes[i].length) {
        try { await execution.validateRoute(basket.routes[i], quote, asset, at); }
        catch { blocker('BASKET_ROUTE', `The immutable executor rejects the route for ${asset}.`); }
      } else if (mode === 'withQuote') blocker('BASKET_ROUTE_MISSING', `Quote-funded creation needs a route to ${asset}.`);
      if (mode === 'inKind') {
        const key = asset.toLowerCase();
        required.set(key, { token: asset, amount: (required.get(key)?.amount || 0n) + basket.amounts[i] });
      }
    }
    const r = c.revenue;
    const revenue = { denominator: uint(r.denominator, 'revenue.denominator', 10_000n),
      accumulation: uint(r.accumulation, 'revenue.accumulation', 10_000n),
      retirement: uint(r.retirement, 'revenue.retirement', 10_000n),
      minStrategyQuote: uint(r.minStrategyQuote, 'revenue.minStrategyQuote') };
    invariant(revenue.denominator > 0n && revenue.accumulation + revenue.retirement <= revenue.denominator,
      'Revenue denominator must be positive; accumulation + retirement must not exceed it');
    const strategies = revenue.accumulation + revenue.retirement;
    invariant(strategies === 0n ? revenue.minStrategyQuote === 0n : revenue.minStrategyQuote > 0n,
      'minStrategyQuote must be positive exactly when a strategy is enabled');
    let fn, args;
    if (mode === 'withQuote') {
      const maxQuote = uint(c.maxQuote, 'maxQuote');
      invariant(maxQuote >= budget, 'maxQuote must cover the launch quoteBudget plus basket acquisition');
      const directQuote = basket.assets.reduce((sum, asset, i) => sum + (same(asset, quote) ? basket.amounts[i] : 0n), 0n);
      if (maxQuote < budget + directQuote) blocker('BASKET_BUDGET', 'maxQuote is below quoteBudget plus direct quote collateral.');
      required.set(quote.toLowerCase(), { token: quote, amount: maxQuote });
      fn = typedRoutes ? 'createVaultWithRoutes' : 'createVaultWithQuote';
      args = [typedRoutes ? { assets: basket.assets, amounts: basket.amounts, routes: typedRoutes } : basket, launch, revenue, maxQuote];
    } else { fn = 'createVaultInKind'; args = [basket, launch, revenue]; }
    transaction = { from: creator, to: factoryAddress, value: fee,
      data: factory.interface.encodeFunctionData(fn, args) };
    plan.creation = { mode, method: fn, basket, revenue, ...(mode === 'withQuote' ? { maxQuote: uint(c.maxQuote, 'maxQuote') } : {}) };
    plan.unsignedTransaction = { ...transaction, chainId: network.chainId };
    if (revenue.retirement !== 0n || (revenue.accumulation !== 0n && basket.assets.some(asset => !same(asset, quote))))
      plan.strategyBlockers.push({ code: 'ORACLE_AND_ROUTE_READINESS',
      message: 'Automated accumulation/retirement also need the committed routes and a sufficiently liquid, mature canonical V3 reference market accepted by the immutable guard. Native V4 launch alone does not create that V3 reference; this planner does not assert strategy readiness.' });
  }
  plan.requiredApprovals = await Promise.all([...required.values()].map(async item => {
    const token = new ethers.Contract(item.token, ERC20_ABI, provider);
    const [balance, allowance] = await Promise.all([token.balanceOf(creator, at), token.allowance(creator, factoryAddress, at)]);
    if (balance < item.amount) blocker('TOKEN_BALANCE', `Creator lacks the required raw balance of ${item.token}.`);
    if (allowance < item.amount) blocker('TOKEN_ALLOWANCE', `Creator allowance to the Fusion factory is insufficient for ${item.token}.`);
    return { ...item, spender: factoryAddress, currentBalance: balance, currentAllowance: allowance };
  }));
  const nativeBalance = await provider.getBalance(creator, block.number);
  plan.nativeFunding = { valueWei: fee, currentCreatorBalanceWei: nativeBalance, transactionGasIsAdditional: true };
  if (nativeBalance < fee) blocker('NATIVE_BALANCE', 'Creator does not hold the native launch fee, before gas.');
  if (c.simulate && transaction) {
    try {
      const result = await provider.send('eth_call', [{ from: transaction.from, to: transaction.to,
        value: ethers.toQuantity(transaction.value), data: transaction.data }, ethers.toQuantity(block.number)]);
      const [simulatedVault] = factory.interface.decodeFunctionResult(plan.creation.method, result);
      invariant(same(simulatedVault, vault), 'Simulation returned an unexpected vault address');
      plan.simulation = { passed: true, blockNumber: block.number, returnedVault: simulatedVault,
        scope: 'Full create call at the pinned block; no state persisted. Actual creator allocation is not returned by this ABI.' };
      plan.economics.quoteBudgetIsSufficient = 'full creation eth_call passed at snapshot';
    } catch (error) {
      plan.simulation = { passed: false, blockNumber: block.number,
        reason: String(error.shortMessage || error.reason || 'eth_call reverted or RPC simulation failed').slice(0, 600) };
      blocker('SIMULATION_FAILED', 'The complete creation eth_call failed. Do not treat the native purchase budget or collateral funding as validated.');
    }
  } else blocker('LAUNCH_NOT_SIMULATED', 'A complete creation eth_call has not validated the budget, collateral, allowances and acquired inventory at this snapshot.');
  const finalBlock = await provider.getBlock(block.number);
  if (!finalBlock || finalBlock.hash !== block.hash) blocker('SNAPSHOT_REORG', 'Pinned block changed during planning; discard this plan and rerun.');
  plan.status = plan.blockers.length ? 'blocked' : (plan.simulation?.passed ? 'simulation-passed-at-snapshot' : 'prepared-unverified');
  return plan;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(HELP); return 0; }
  const read = file => file ? JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) : {};
  const config = mergeInputs(args, read(args.config));
  const manifest = read(args.manifest);
  const rpc = args.rpc || process.env.BASE_RPC_URL;
  invariant(rpc, 'Set BASE_RPC_URL or pass --rpc; --help is available without an RPC');
  const { artifacts } = require('./hardhat-runtime.cjs').loadHardhat();
  const provider = new ethers.JsonRpcProvider(rpc);
  try {
    const plan = await buildPlan({ provider, config, manifest,
      artifactLoader: name => artifacts.readArtifact(name),
      onProgress: count => process.stderr.write(`Mining native cccc salt: ${count} candidates checked\n`) });
    const text = json(plan);
    if (args.out) {
      const output = path.resolve(args.out);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, text);
      process.stderr.write(`Wrote ${output}; status: ${plan.status}; blockers: ${plan.blockers.length}\n`);
    } else process.stdout.write(text);
    return plan.blockers.length ? 2 : 0;
  } finally { provider.destroy(); }
}

if (require.main === module) main().then(code => { process.exitCode = code; }).catch(error => {
  // Avoid dumping RPC connection objects, URLs or environment variables.
  process.stderr.write(`Planning failed: ${error.shortMessage || error.reason || error.message}\n`);
  process.exitCode = 1;
});

module.exports = { BASE, OPTIONS_TYPE, HELP, parseArgs, mergeInputs, predictVaultLocal, vaultPredictor, nativeCreatorSalt, scopedSalt, mineSalt,
  encodeOptions, feeBreakdown, deriveEconomics, buildPlan, main, json };
