const { expect } = require('chai');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { ethers } = require('ethers');
const { parseArgs, mergeInputs, encodeOptions, deriveEconomics, feeBreakdown, scopedSalt,
  nativeCreatorSalt, OPTIONS_TYPE } = require('../../scripts/contracts/plan-clanker.cjs');

describe('Clanker read-only planner units', function () {
  it('prints help without an RPC and exposes no signing or broadcast command', function () {
    const stdout = execFileSync(process.execPath, [path.join(__dirname, '../../scripts/contracts/plan-clanker.cjs'), '--help'],
      { env: { ...process.env, BASE_RPC_URL: '' }, encoding: 'utf8' });
    expect(stdout).to.include('no signing or broadcasting');
    expect(stdout).to.include('--simulate');
    expect(() => parseArgs(['--broadcast'])).to.throw('Unknown flag');
    expect(() => parseArgs(['--private-key', 'secret'])).to.throw('Unknown flag');
    expect(() => parseArgs(['--factory'])).to.throw('Missing value');
  });

  it('keeps token/quote raw amounts as strings and handles boolean flags without string coercion', function () {
    const args = parseArgs(['--seed-shares', '10000000000000000000000000000', '--buy-tax-rate', '2000000', '--anti-snipe']);
    const merged = mergeInputs(args, { options: { sellTaxRate: '3000000', antiSnipeEnabled: false } });
    expect(merged.seedShares).to.equal('10000000000000000000000000000');
    expect(merged.options.buyTaxRate).to.equal('2000000');
    expect(merged.options.sellTaxRate).to.equal('3000000');
    expect(merged.options.antiSnipeEnabled).to.equal(true);
  });

  it('counts reserve plus creator minimum and collateralizes all outstanding shares', function () {
    const e = deriveEconomics(1000n, 200n, 100n);
    expect(e.unissuedInventory).to.equal(800n);
    expect(e.minimumPurchasedShares).to.equal(900n);
    expect(e.maximumSharesRemainingOutsidePurchase).to.equal(100n);
    expect(e.collateralDenominator).to.equal(200n);
    expect(e.minimumPurchasePercent).to.equal('90.0');
    expect(e.indicativeConstantProductCostToInitialFDVRatio.numerator /
      e.indicativeConstantProductCostToInitialFDVRatio.denominator).to.equal(9n);
    expect(() => deriveEconomics(1000n, 200n, 200n)).to.throw('strictly below');
    expect(() => deriveEconomics(1000n, 0n, 1n)).to.throw('seedShares');
  });

  it('uses the inclusive total fee and the native protocol floor before dividend/vault allocation', function () {
    const policy = { protocolFeeConfiguration: { protocolTaxShare: 10_000_000n,
      minimumProtocolFeeRate: 500_000n, maximumProtocolFeeRate: 1_000_000n } };
    const fees = feeBreakdown(2_000_000n, policy, 40_000_000n);
    expect(fees.basisPoints).to.deep.equal({ total: '200.0', protocol: '50.0', vault: '90.0', holderDividends: '60.0' });
    expect(fees.numerators.protocol + fees.numerators.vault + fees.numerators.holderDividends).to.equal(fees.numerators.total);
    expect(() => feeBreakdown(400_000n, policy, 0n)).to.throw('protocol floor');
  });

  it('encodes exactly ten native option words and keeps the creator-specific salt namespaces distinct', function () {
    const options = { version: 1, buyTaxRate: 2_000_000n, sellTaxRate: 3_000_000n,
      dividendAllocationShare: 40_000_000n, minimumDividendHolding: 10n ** 18n,
      expectedConfigVersion: 7n, expectedQuoteRevision: 9n, expectedStartTick: -123456,
      antiSnipeEnabled: false, metadataEditable: false };
    const encoded = encodeOptions(options);
    expect(ethers.getBytes(encoded)).to.have.length(320);
    const [decoded] = ethers.AbiCoder.defaultAbiCoder().decode([OPTIONS_TYPE], encoded);
    expect(decoded.expectedStartTick).to.equal(-123456n);
    const adapter = '0x1111111111111111111111111111111111111111';
    const vaultA = '0x2222222222222222222222222222222222222222';
    const vaultB = '0x3333333333333333333333333333333333333333';
    const salt = ethers.id('copied user salt');
    const expectedCreatorSalt = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [vaultA, salt]));
    const expectedNativeScope = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [adapter, expectedCreatorSalt]));
    expect(nativeCreatorSalt(vaultA, salt)).to.equal(expectedCreatorSalt);
    expect(scopedSalt(adapter, vaultA, salt)).to.equal(expectedNativeScope);
    expect(scopedSalt(adapter, vaultA, salt)).not.to.equal(scopedSalt(adapter, vaultB, salt));
  });
});
