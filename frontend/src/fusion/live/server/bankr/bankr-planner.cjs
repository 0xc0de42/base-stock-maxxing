"use strict";

// READ ONLY: no wallet, signer, sendTransaction, or pad registration is used.
// Planning mirrors @bankr/launch-sdk@1.0.0 dist/launch/settings.js and draft.js:
//   payeesOf -> keccak256(abi.encode(PadTerms)); settings.resolve; native
//   computeTokenAddress. The deployed adapter constructs the actual parameters.
const { ethers } = require("ethers");
const published = require("./bankr-native.json");
const fusionAbis = require("./fusion-bankr-abis.json");

const BASE = Object.freeze({
  chainId: 8453n,
  factory: "0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E",
  ledger: "0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7",
  hook: "0xf8Df392d399aF9c1235B02e5df8c56fEdb7978Cc",
  settings: "0xdaaee43D50D7b081C6b990eD362E2d4cFc56e1aa",
  registry: "0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80",
  poolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
});
const NATIVE_CONFIG = "tuple(uint256 poolShares,int24 expectedStartTick,uint256 curveId,uint24 buyFeePips,uint24 sellFeePips,uint16 holdersBps,uint16 autoLpBps,uint256 devBuyMinOut,bytes32 expectedTermsHash,address expectedToken,bytes32 operatorPayeesHash,tuple(bytes32 nonce,uint256 deadline,bytes signature) authorization,tuple(uint256 priceUsdE18,uint64 observedAt,uint64 expiresAt,bytes signature) priceAttestation)";
const KNOB = Object.freeze({ steadyPips: 0, startPips: 1, decaySecs: 2, holdersBps: 4, autoLpBps: 5, vestBps: 7, vestedTotalBps: 9,
  supply: 13, capSecs: 15, devBuyMaxBps: 16, startFdvUsd: 18 });
const coder = ethers.AbiCoder.defaultAbiCoder();
const json = (value) => JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v, 2);

function artifact(source, name) {
  if (name === "FusionFactory") return fusionAbis.factory;
  if (name === "FusionBankrAdapter") return fusionAbis.adapter;
  throw new Error("Unknown fixed Bankr planner ABI");
}

// ethers Result has method names such as push; ABI-directed conversion avoids
// treating a tuple's field named `push` as Array.prototype.push.
function plain(type, value) {
  if (type.baseType === "array") return Array.from(value, (v) => plain(type.arrayChildren, v));
  if (type.baseType === "tuple") return Object.fromEntries(type.components.map((p, i) => [p.name || String(i), plain(p, value[i])]));
  return value;
}

// Exact overlap/default clamping in SDK launch/settings.js: knobInForce, which
// follows native SettingsRead.range. Native resolve remains the final authority.
function effectiveKnob(pad, limits, name) {
  const i = KNOB[name], row = pad.ranges[i], lim = limits[i];
  if (!row || !lim) throw new Error(`Published settings do not contain knob ${name}`);
  let min = row.min, max = row.max, dflt = row.dflt;
  if (min < lim.min) min = lim.min;
  if (min > lim.max) min = lim.max;
  if (max > lim.max) max = lim.max;
  if (max < lim.min) max = lim.min;
  if (dflt < min) dflt = min;
  if (dflt > max) dflt = max;
  return { min, max, dflt };
}

function failure(error, interfaces) {
  const data = error.data || error.info?.error?.data;
  if (typeof data === "string") {
    for (const iface of interfaces) {
      try {
        const parsed = iface.parseError(data);
        if (parsed) return { error: parsed.name, arguments: Array.from(parsed.args) };
      } catch (_) { /* Try the next published ABI. */ }
    }
  }
  return { error: error.code || error.name || "ReadFailed",
    detail: String(error.shortMessage || "RPC read or ABI decoding failed").replace(/https?:\/\/\S+/g, "[RPC endpoint]") };
}

function amount(value, label) {
  if ((typeof value !== "string" || !/^\d+$/.test(value)) && !(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
    throw new Error(`${label} must be a nonnegative integer string in raw units`);
  }
  return BigInt(value);
}

async function plan(input, provider) {
  if (!input.factory || !input.creator || !input.launch || !input.bankr) {
    throw new Error("Input needs factory, creator, launch, and bankr; see docs/BANKR.md");
  }
  const factoryAddress = ethers.getAddress(input.factory);
  const creator = ethers.getAddress(input.creator);
  for (const field of ["name", "symbol"]) {
    if (typeof input.launch[field] !== "string" || !input.launch[field].length) throw new Error(`launch.${field} is required`);
  }
  if (!ethers.isHexString(input.launch.salt, 32)) throw new Error("launch.salt must be bytes32");
  const network = await provider.getNetwork();
  if (network.chainId !== BASE.chainId && network.chainId !== 31337n) throw new Error("Use Base 8453 or local development chain 31337");
  const block = await provider.getBlock("latest");
  const blockTag = block.number;
  const opts = { blockTag };
  const report = {
    mode: "read-only", chainId: network.chainId, blockNumber: block.number, blockHash: block.hash, blockTimestamp: block.timestamp,
    factory: factoryAddress, creator, planStatus: "unresolved", readyForSubmission: false,
    broadcast: false, fullCreationSimulation: false, blockers: [],
    limitations: ["No full Fusion creation has been simulated; basket balances, approvals, slippage, and creation success are not established.",
      "No launchpad has been registered and no signature has been requested or generated.",
      "Any supplied authorization signature still needs validation in a full creation simulation."],
    source: published.provenance,
  };
  const issue = (code, detail) => report.blockers.push({ code, detail });
  const fusion = new ethers.Contract(factoryAddress, artifact("common/FusionFactory.sol", "FusionFactory"), provider);
  const [adapterAddress, quote, cap, vault] = await Promise.all([
    fusion.launchAdapter(opts), fusion.settlementToken(opts), fusion.maxSupply(opts),
    fusion.predictVault(creator, input.launch.salt, opts),
  ]);
  const adapter = new ethers.Contract(adapterAddress, artifact("bankr/FusionBankrAdapter.sol", "FusionBankrAdapter"), provider);
  const [nativeAddress, padId, boundFactory, adapterLedger, adapterManager, adapterHook] = await Promise.all([
    adapter.nativeFactory(opts), adapter.launchpadId(opts), adapter.fusionFactory(opts),
    adapter.feeLedger(opts), adapter.poolManager(opts), adapter.nativeHook(opts),
  ]);
  if (boundFactory.toLowerCase() !== factoryAddress.toLowerCase()) issue("FACTORY_BINDING", "Adapter is not bound to this Fusion factory.");
  const native = new ethers.Contract(nativeAddress, published.factory, provider);
  const [settingsAddress, registryAddress, paused, gated, liveHook, liveLedger, manager] = await Promise.all([
    native.settings(opts), native.launchpadRegistry(opts), native.paused(opts), native.launchGated(opts),
    native.hook(opts), native.ledger(opts), native.poolManager(opts),
  ]);
  report.addresses = { fusionFactory: factoryAddress, adapter: adapterAddress, vault, quote,
    nativeFactory: nativeAddress, ledger: liveLedger, hook: liveHook, settings: settingsAddress,
    registry: registryAddress, poolManager: manager };
  if (paused) issue("FACTORY_PAUSED", "Native factory is paused.");
  if (gated && padId !== 0n) issue("LAUNCH_GATED", "Native factory currently permits only Bankr pad 0. This independent pad cannot launch until the native gate allows it.");
  if (liveHook.toLowerCase() !== adapterHook.toLowerCase()) issue("HOOK_ROTATED", "Native factory's current hook differs from the adapter's immutable hook; reviewed redeployment is required.");
  if (liveLedger.toLowerCase() !== adapterLedger.toLowerCase() || manager.toLowerCase() !== adapterManager.toLowerCase()) {
    issue("SUITE_MISMATCH", "Native ledger or PoolManager differs from the adapter binding.");
  }
  if (network.chainId === BASE.chainId) {
    for (const [key, actual] of Object.entries({ factory: nativeAddress, ledger: liveLedger, hook: liveHook,
      settings: settingsAddress, registry: registryAddress, poolManager: manager })) {
      if (actual.toLowerCase() !== BASE[key].toLowerCase()) issue("NONCANONICAL_SUITE", `${key} is not the verified SDK 1.0.0 Base address.`);
    }
  }
  const settings = new ethers.Contract(settingsAddress, published.settings, provider);
  const registry = new ethers.Contract(registryAddress, published.registry, provider);
  const interfaces = [settings.interface, native.interface, registry.interface, adapter.interface];
  const [padRaw, limitsRaw, allowedFlags, registryPadRaw, quoteRaw, padQuoteRaw, padTakesQuote, padCount, registrationBond] = await Promise.all([
    settings.padConfig(padId, opts), settings.limits(opts), settings.allowedFlags(opts),
    registry.getLaunchpad(padId, opts), settings.quoteTerms(quote, opts), settings.padQuoteTerms(padId, quote, opts),
    settings.isQuoteAllowed(padId, quote, opts),
    registry.launchpadCount(opts), registry.registrationBondWei(opts),
  ]);
  const pad = plain(settings.interface.getFunction("padConfig").outputs[0], padRaw);
  const limits = plain(settings.interface.getFunction("limits").outputs[0], limitsRaw);
  const registryPad = plain(registry.interface.getFunction("getLaunchpad").outputs[0], registryPadRaw);
  const quoteTerms = plain(settings.interface.getFunction("quoteTerms").outputs[0], quoteRaw);
  const padQuoteTerms = plain(settings.interface.getFunction("padQuoteTerms").outputs[0], padQuoteRaw);
  const knobs = Object.fromEntries(Object.keys(KNOB).map((name) => [name, effectiveKnob(pad, limits, name)]));
  const effectiveFlags = pad.flags & allowedFlags;
  const requiredAllocation = cap - amount(input.bankr.poolShares, "bankr.poolShares");
  const allocationBpsCeil = (requiredAllocation * 10_000n + cap - 1n) / cap;
  report.preflight = { launchpadId: padId, factoryPaused: paused, launchGated: gated, padCount,
    registryPad, effectiveFlags, effectiveKnobs: knobs, quoteTerms, padQuoteTerms, padTakesQuote,
    registrationBondWei: registrationBond, allocationBpsCeil };
  if (padId > padCount) issue("UNKNOWN_PAD", "The adapter's launchpad ID is not registered.");
  if (registryPad.paused) issue("PAD_PAUSED", "The native launchpad is paused.");
  if ((effectiveFlags & 2n) === 0n) issue("ALLOCATIONS_DISABLED", "Native owner/pad flags do not permit extra allocations.");
  if (knobs.vestBps.min > 0n || allocationBpsCeil > knobs.vestBps.max || allocationBpsCeil > knobs.vestedTotalBps.max) {
    issue("ALLOCATION_CAP", "The immediate nonpool allocation exceeds a native pad/global ceiling, or creator vestBps=0 is not permitted.");
  }
  if (knobs.capSecs.min > 0n) issue("CAP_REQUIRED", "Native pad does not permit the zero wallet-cap duration required by this adapter.");
  if (knobs.decaySecs.min > 0n) issue("DECAY_REQUIRED", "Native pad requires a decaying opening fee; this adapter uses flat perpetual fees.");
  if (cap < knobs.supply.min * 10n ** 18n || cap > knobs.supply.max * 10n ** 18n) issue("SUPPLY_RANGE", "Fusion total supply is outside the native effective whole-token range.");
  if ((effectiveFlags & 16n) !== 0n) issue("TAKEOVER_ENABLED", "Native resolved takeover must be false; this adapter rejects community takeover.");
  if ((!quoteTerms.allowed && (effectiveFlags & 32n) === 0n) || !padTakesQuote) issue("QUOTE_DISABLED", "Native settings/pad do not currently permit this settlement quote.");
  const opSteady = pad.terms.steadySharesWad.reduce((s, x) => s + x, 0n);
  const opDecay = pad.terms.decay.on ? pad.terms.decay.sharesWad.reduce((s, x) => s + x, 0n) : 0n;
  if (opSteady !== 0n || opDecay !== 0n || (pad.terms.decay.on && pad.terms.decay.autoLpBps !== 0n)) {
    issue("OPERATOR_SHARE", "This Fusion adapter requires zero additional pad operator/decay LP share.");
  }
  // SDK padTermsHash is exactly keccak256(abi.encode(the official PadTerms tuple)).
  const termsType = settings.interface.getFunction("payeesOf").outputs[0];
  const operatorPayeesHash = ethers.keccak256(coder.encode([termsType], [pad.terms]));
  const b = input.bankr;
  const placement = await placeStartTick(input, { settings, padId, quote, cap, quoteTerms, knobs, opts });
  report.preflight.startPlacement = placement;
  const nativeConfig = {
    poolShares: amount(b.poolShares, "bankr.poolShares"), expectedStartTick: placement.tick,
    curveId: b.curveId == null ? 0n : amount(b.curveId, "bankr.curveId"),
    buyFeePips: b.buyFeePips == null ? knobs.steadyPips.dflt : amount(b.buyFeePips, "bankr.buyFeePips"),
    sellFeePips: b.sellFeePips == null ? knobs.steadyPips.dflt : amount(b.sellFeePips, "bankr.sellFeePips"),
    holdersBps: amount(b.holdersBps ?? "0", "bankr.holdersBps"),
    autoLpBps: amount(b.autoLpBps ?? "0", "bankr.autoLpBps"),
    devBuyMinOut: amount(b.devBuyMinOut ?? "0", "bankr.devBuyMinOut"),
    expectedTermsHash: ethers.ZeroHash, expectedToken: ethers.ZeroAddress, operatorPayeesHash,
    authorization: b.authorization ?? { nonce: ethers.ZeroHash, deadline: "0", signature: "0x" },
    priceAttestation: b.priceAttestation ?? { priceUsdE18: "0", observedAt: "0", expiresAt: "0", signature: "0x" },
  };
  const launch = input.launch;
  const config = { name: launch.name, symbol: launch.symbol, metadataURI: launch.metadataURI ?? "", salt: launch.salt,
    maxSupply: cap, seedShares: amount(launch.seedShares, "launch.seedShares"),
    minCreatorShares: amount(launch.minCreatorShares, "launch.minCreatorShares"),
    quoteBudget: amount(launch.quoteBudget ?? "0", "launch.quoteBudget"),
    deadline: launch.deadline == null ? BigInt(block.timestamp) + 1800n : amount(launch.deadline, "launch.deadline"),
    protocolData: coder.encode([NATIVE_CONFIG], [nativeConfig]) };
  if (launch.maxSupply != null && amount(launch.maxSupply, "launch.maxSupply") !== cap) issue("SUPPLY_MISMATCH", "Requested cap differs from the deployed Fusion system cap; the deployed cap is used in the output.");
  if (config.deadline <= BigInt(block.timestamp)) issue("DEADLINE", "The creation deadline has expired.");
  if (config.quoteBudget > 0n && (effectiveFlags & 1n) === 0n) issue("DEV_BUY_DISABLED", "The native pad does not permit this launch buy.");
  const needsAuth = padId === 0n || registryPad.signer !== ethers.ZeroAddress;
  if (needsAuth && nativeConfig.authorization.signature === "0x") issue("AUTHORIZATION_REQUIRED", "This native pad requires its signer's authorization over this exact adapter launch; no signature was obtained.");
  if (quoteTerms.allowed && quoteTerms.mode === 2n && nativeConfig.priceAttestation.signature === "0x") issue("PRICE_ATTESTATION_REQUIRED", "The native quote requires a fresh Bankr pricing attestation; this helper cannot issue it.");
  for (const key of ["holdersBps", "autoLpBps"]) {
    if (nativeConfig[key] < knobs[key].min || nativeConfig[key] > knobs[key].max) {
      issue("NATIVE_SPLIT_RANGE", `${key} is outside the native effective pad/global range.`);
    }
  }
  if (nativeConfig.holdersBps + nativeConfig.autoLpBps >= 10_000n) issue("NO_VAULT_RESIDUAL", "Native holder and LP slices must sum to less than 10000 bps.");
  if (nativeConfig.autoLpBps > 0n) {
    const amounts = padQuoteTerms.ownAmounts ? padQuoteTerms : quoteTerms;
    if (amounts.compoundFloor === 0n || amounts.compoundFloor > amounts.compoundCap || amounts.compoundCap < 2n) {
      issue("AUTO_LP_NEEDS_COMPOUND_TERMS", "Native auto-LP needs configured quote/pad compoundFloor>0 and compoundCap>=floor,>=2 raw units. This adapter takes those configured terms and does not override them.");
    }
  }
  try {
    const range = await settings.startTickBounds(padId, quote, cap, nativeConfig.priceAttestation, opts);
    report.preflight.startTickBounds = { lowest: range[0], highest: range[1], tickSpacing: 200 };
    if (nativeConfig.expectedStartTick % 200 !== 0 || BigInt(nativeConfig.expectedStartTick) < range[0]
      || BigInt(nativeConfig.expectedStartTick) > range[1]) issue("START_TICK", "Expected start tick must be spacing-200 aligned and inside the native startTickBounds.");
  } catch (error) {
    report.preflight.startTickBounds = failure(error, interfaces);
  }

  let params;
  try {
    params = plain(adapter.interface.getFunction("buildParams").outputs[0], await adapter.buildParams(vault, quote, config, opts));
    report.nativeParams = params;
    const resolved = await settings.resolve(adapterAddress, 0, params, opts);
    const resolvedTerms = plain(settings.interface.getFunction("resolve").outputs[0], resolved[0]);
    nativeConfig.expectedTermsHash = resolved[1];
    nativeConfig.expectedToken = await native.computeTokenAddress(adapterAddress, params.salt, params, opts);
    config.protocolData = coder.encode([NATIVE_CONFIG], [nativeConfig]);
    params = plain(adapter.interface.getFunction("buildParams").outputs[0], await adapter.buildParams(vault, quote, config, opts));
    // Re-resolve the fully pinned exact call, just as the SDK checks its draft.
    const pinned = await settings.resolve(adapterAddress, 0, params, opts);
    const predicted = await native.computeTokenAddress(adapterAddress, params.salt, params, opts);
    if (pinned[1] !== nativeConfig.expectedTermsHash || predicted.toLowerCase() !== nativeConfig.expectedToken.toLowerCase()) {
      throw new Error("Native prediction or resolved terms changed within the fixed block");
    }
    const escrow = await native.computeVestingEscrow(adapterAddress, params.salt, opts);
    report.resolved = { terms: resolvedTerms, resolvedHash: nativeConfig.expectedTermsHash,
      predictedToken: predicted, predictedVestingEscrow: escrow };
    report.nativeParams = params;
    report.nativeTermsHashForAuthorization = await native.hashLaunchTerms(params, adapterAddress, 0, opts);
    if (needsAuth && BigInt(nativeConfig.authorization.deadline) > 0n) {
      report.authorizationDigest = await registry.hashLaunchAuthorization(padId, adapterAddress,
        report.nativeTermsHashForAuthorization, nativeConfig.authorization.nonce, nativeConfig.authorization.deadline, opts);
    }
    const vanity = registryPad.vanity;
    const mask = vanity.nibbles === 0n ? 0n : (1n << (4n * vanity.nibbles)) - 1n;
    if (mask !== 0n && (BigInt(predicted) & mask) !== vanity.suffix) issue("VANITY_MISMATCH", "Derived token does not match this pad's vanity suffix; choose another Fusion salt and replan.");
    if (padId !== 0n && (BigInt(predicted) & 0xfffn) === 0xba3n) issue("BANKR_SUFFIX_RESERVED", "Non-Bankr pads cannot use Bankr's reserved ba3 suffix; choose another Fusion salt and replan.");
    if (resolvedTerms.takeover) issue("RESOLVED_TAKEOVER", "Resolved terms permit community takeover; adapter will reject.");
    const existing = await Promise.all([provider.getCode(vault, blockTag), provider.getCode(predicted, blockTag), provider.getCode(escrow, blockTag)]);
    if (existing.some((code) => code !== "0x")) issue("ADDRESS_ALREADY_DEPLOYED", "Predicted vault, token or escrow already has code; use a fresh salt.");
    report.planStatus = report.blockers.length ? "resolved-but-blocked" : "resolved-not-simulated";
  } catch (error) {
    issue("NATIVE_RESOLUTION_FAILED", failure(error, interfaces));
    report.unresolvedPins = { expectedTermsHash: nativeConfig.expectedTermsHash, expectedToken: nativeConfig.expectedToken };
  }
  const finalBlock = await provider.getBlock(blockTag);
  if (!finalBlock || finalBlock.hash !== block.hash) {
    issue("BLOCK_REORG", "The planning block changed during reads; discard this plan and rerun.");
    if (report.resolved) report.planStatus = "resolved-but-blocked";
  }
  report.fusionConfig = config;
  report.bankrConfig = nativeConfig;
  return report;
}

// Exact SDK 1.0.0 economics.js grid placement; settings.startTickBounds supplies
// the native quote-price anchor. No browser price or ticker inference is used.
function startTickForFdv(i) {
  const s = 200;
  const exact = i.highest - Math.log(i.maxStartFdvUsd / i.targetFdvUsd) / Math.log(1.0001);
  const low = Math.ceil(i.lowest / s) * s, high = Math.floor(i.highest / s) * s;
  if (low > high || !(i.targetFdvUsd > 0) || !(i.maxStartFdvUsd > 0)) return null;
  return Math.min(Math.max(Math.floor(exact / s) * s, low), high);
}
async function placeStartTick(input, state) {
  const b = input.bankr;
  if (b.expectedStartTick != null) {
    if (b.startFdvUsd != null) throw new Error("Choose an initial FDV or an explicit start tick, not both");
    if (!Number.isInteger(b.expectedStartTick) || Math.abs(b.expectedStartTick) > 887200 || b.expectedStartTick % 200 !== 0)
      throw new Error("Initial tick must be aligned to the native 200-tick grid");
    return { tick: b.expectedStartTick, source: "explicit-tick" };
  }
  if (!state.quoteTerms.allowed || state.quoteTerms.mode === 0n)
    throw new Error("This quote has no native USD price; provide a reviewed explicit start tick");
  if (state.quoteTerms.mode === 2n && (!b.priceAttestation || b.priceAttestation.signature === "0x"))
    throw new Error("The native quote requires an authorized pricing attestation");
  const range = state.knobs.startFdvUsd;
  const min = Number(range.min), max = Number(range.max), dflt = Number(range.dflt);
  const curveId = amount(b.curveId ?? "0", "bankr.curveId");
  const scales = { 0: 1, 1: 0.25, 2: 1 };
  const named = b.startFdvUsd == null ? null : Number(b.startFdvUsd);
  if (named != null && (!Number.isFinite(named) || named <= 0 || named < min || named > max))
    throw new Error("Initial FDV is outside native launchpad policy");
  if (named == null && scales[String(curveId)] == null) throw new Error("This curve requires an explicit initial FDV or start tick");
  const target = named ?? Math.min(Math.max(dflt * scales[String(curveId)], min), max);
  const bounds = await state.settings.startTickBounds(state.padId, state.quote, state.cap,
    b.priceAttestation ?? { priceUsdE18: "0", observedAt: "0", expiresAt: "0", signature: "0x" }, state.opts);
  const lowest = Number(bounds[0]), highest = Number(bounds[1]);
  const tick = startTickForFdv({ lowest, highest, maxStartFdvUsd: max, targetFdvUsd: target });
  if (tick === null) throw new Error("No permitted native start tick fits this initial FDV");
  if (named != null && Math.floor((highest - Math.log(max / target) / Math.log(1.0001)) / 200) * 200 !== tick)
    throw new Error("Initial FDV is outside the native tick window");
  return { tick, source: named == null ? "native-pad-default" : "native-usd-bounds", targetFdvUsd: target,
    lowest, highest, minStartFdvUsd: min, maxStartFdvUsd: max, tickSpacing: 200 };
}
module.exports = { plan, effectiveKnob, plain, NATIVE_CONFIG, BASE, startTickForFdv, placeStartTick };
