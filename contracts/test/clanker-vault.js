const { expect } = require('chai');
const { ethers } = require('hardhat');

const SHARE = 10n ** 18n;
const USDC = 10n ** 6n;
const feePreset = { depositRate: 2_000_000, withdrawalRate: 2_000_000, accumulationBps: 7_000 };

async function deploy(name, ...args) {
  const contract = await (await ethers.getContractFactory(name)).deploy(...args);
  return contract.waitForDeployment();
}

async function fixture() {
  const [creator, investor, treasury] = await ethers.getSigners();
  const quote = await deploy('FusionTestToken', 'USDC', 6);
  const asset = await deploy('FusionTestToken', 'STOCK', 6);
  const executor = await deploy('ClankerVaultExecutionMock', quote.target, asset.target);
  const factory = await deploy('ClankerVaultFactory', quote.target, executor.target, treasury.address);
  for (const address of [creator.address, investor.address, executor.target]) {
    await quote.mint(address, 1_000n * USDC);
  }
  await asset.mint(executor.target, 1_000n * USDC);
  await quote.approve(factory.target, ethers.MaxUint256);
  const { timestamp } = await ethers.provider.getBlock('latest');
  const creation = {
    name: 'Stock Basket', symbol: 'STOK', metadataURI: 'ipfs://test', salt: ethers.id('stock-basket'),
    assets: [asset.target], amounts: [98n * USDC], maxQuote: 120n * USDC, deadline: timestamp + 1_000,
    fees: feePreset,
  };
  return { creator, investor, treasury, quote, asset, executor, factory, creation };
}

async function launch(state, overrides = {}) {
  const creation = { ...state.creation, ...overrides };
  const expected = await state.factory.predictVault(state.creator.address, creation.salt);
  await state.factory.createPortfolio(creation);
  return ethers.getContractAt('ClankerVault', expected);
}

describe('Clanker Vault USDC lifecycle', function () {
  it('funds a single share token, charges the actual initial debit, and keeps donations out of backing', async function () {
    const state = await fixture();
    const { creator, treasury, quote, asset, factory, creation } = state;
    const predicted = await factory.predictVault(creator.address, creation.salt);
    await quote.transfer(predicted, 123n);
    const before = await quote.balanceOf(creator.address);
    await expect(factory.createPortfolio(creation)).to.emit(factory, 'PortfolioCreated')
      .withArgs(creator.address, predicted, predicted, 98n * SHARE, 100n * USDC);

    const vault = await ethers.getContractAt('ClankerVault', predicted);
    const escrow = await ethers.getContractAt('VaultFeeEscrow', await vault.feeEscrow());
    expect(before - await quote.balanceOf(creator.address)).to.equal(100n * USDC);
    expect(await factory.vaultOf(predicted)).to.equal(predicted);
    expect(await vault.balanceOf(creator.address)).to.equal(98n * SHARE);
    expect(await vault.collateralBalance(asset.target)).to.equal(98n * USDC);
    expect(await vault.cashBalance()).to.equal(1_050_000n);
    expect(await quote.balanceOf(predicted)).to.equal(1_050_123n);
    expect(await vault.previewCash(98n * SHARE, false)).to.equal(1_050_000n);
    expect(await escrow.owed(treasury.address, quote.target)).to.equal(500_000n);
    expect(await escrow.owed(creator.address, quote.target)).to.equal(450_000n);
    expect(await quote.balanceOf(escrow.target)).to.equal(950_000n);
    expect(await quote.allowance(predicted, state.executor.target)).to.equal(0);
    expect(await quote.allowance(predicted, escrow.target)).to.equal(0);
  });

  it('includes retained cash in subsequent purchases, pays net USDC, and closes without stranded fees', async function () {
    const state = await fixture();
    const { creator, investor, quote, asset, creation } = state;
    const vault = await launch(state, { fees: { ...feePreset, withdrawalRate: 1_000_000 } });
    const escrow = await ethers.getContractAt('VaultFeeEscrow', await vault.feeEscrow());
    await quote.connect(investor).approve(vault.target, 120n * USDC);
    expect(await vault.previewCash(98n * SHARE, true)).to.equal(1_050_000n);
    const beforeBuy = await quote.balanceOf(investor.address);
    await expect(vault.connect(investor).depositQuote(98n * SHARE, 120n * USDC, creation.deadline)).to.emit(vault, 'Deposited')
      .withArgs(investor.address, 98n * SHARE, 101_071_429n, [98n * USDC]);
    expect(beforeBuy - await quote.balanceOf(investor.address)).to.equal(101_071_429n);
    expect(await vault.cashBalance()).to.equal(3_161_251n);

    const beforeSell = await quote.balanceOf(investor.address);
    await expect(vault.connect(investor).redeemQuote(98n * SHARE, 98_584_818n, creation.deadline)).to.emit(vault, 'Redeemed')
      .withArgs(investor.address, 98n * SHARE, 98_584_818n, [98n * USDC]);
    expect(await quote.balanceOf(investor.address) - beforeSell).to.equal(98_584_818n);
    expect(await asset.balanceOf(investor.address)).to.equal(0);
    expect(await vault.cashBalance()).to.equal(1_929_159n);

    await expect(vault.redeemQuote(98n * SHARE, 98_929_867n, creation.deadline)).to.emit(vault, 'Closed');
    expect(await vault.totalSupply()).to.equal(0);
    expect(await vault.cashBalance()).to.equal(0);
    expect(await quote.balanceOf(vault.target)).to.equal(0);
    expect(await quote.balanceOf(escrow.target)).to.equal(await escrow.totalOwed());
    const claim = await escrow.owed(creator.address, quote.target);
    const creatorBeforeClaim = await quote.balanceOf(creator.address);
    await escrow.connect(investor).claimFor(creator.address, quote.target);
    expect(await quote.balanceOf(creator.address) - creatorBeforeClaim).to.equal(claim);
    await expect(vault.depositQuote(SHARE, USDC, creation.deadline)).to.be.revertedWithCustomError(vault, 'Inactive');
  });

  it('rolls back registration, underlying transfers and fees when an execution bound is missed', async function () {
    const state = await fixture();
    const { creator, quote, asset, factory, executor, creation } = state;
    const predicted = await factory.predictVault(creator.address, creation.salt);
    const before = await quote.balanceOf(creator.address);
    await expect(factory.createPortfolio({ ...creation, maxQuote: 99n * USDC })).to.be.reverted;
    expect(await factory.isVault(predicted)).to.equal(false);
    expect(await quote.balanceOf(creator.address)).to.equal(before);
    const vault = await launch(state);
    const escrow = await ethers.getContractAt('VaultFeeEscrow', await vault.feeEscrow());
    const feeBefore = await escrow.totalOwed();
    await expect(vault.redeemQuote(98n * SHARE, 98n * USDC, creation.deadline)).to.be.revertedWithCustomError(vault, 'Slippage');
    await executor.setSellDisabled(true);
    await expect(vault.redeemQuote(98n * SHARE, 1n, creation.deadline)).to.be.revertedWithCustomError(executor, 'InvalidTrade');
    expect(await vault.balanceOf(creator.address)).to.equal(98n * SHARE);
    expect(await vault.collateralBalance(asset.target)).to.equal(98n * USDC);
    expect(await asset.balanceOf(vault.target)).to.equal(98n * USDC);
    expect(await vault.cashBalance()).to.equal(1_050_000n);
    expect(await escrow.totalOwed()).to.equal(feeBefore);
  });

  it('reinvests only accounted cash into proportional backing without issuing shares', async function () {
    const state = await fixture();
    const { creator, investor, quote, asset, executor, creation } = state;
    const vault = await launch(state, { assets: [asset.target, quote.target], amounts: [49n * USDC, 49n * USDC] });
    const escrow = await ethers.getContractAt('VaultFeeEscrow', await vault.feeEscrow());
    const feesBefore = await escrow.totalOwed();
    await quote.transfer(vault.target, USDC);

    await expect(vault.connect(investor).reinvestCash(SHARE, USDC, creation.deadline))
      .to.be.revertedWithCustomError(vault, 'Unauthorized');
    await expect(vault.reinvestCash(SHARE, USDC, 0)).to.be.revertedWithCustomError(vault, 'Slippage');
    await expect(vault.reinvestCash(SHARE, 1_100_000n, creation.deadline))
      .to.be.revertedWithCustomError(vault, 'InvalidAmount');
    await expect(vault.reinvestCash(SHARE, 900_000n, creation.deadline)).to.be.revertedWithCustomError(vault, 'Slippage');
    expect(await vault.cashBalance()).to.equal(1_050_000n);
    expect(await asset.balanceOf(vault.target)).to.equal(49n * USDC);

    await expect(vault.reinvestCash(SHARE, USDC, creation.deadline)).to.emit(vault, 'CashReinvested')
      .withArgs(creator.address, SHARE, USDC, [500_000n, 500_000n]);
    expect(await vault.totalSupply()).to.equal(98n * SHARE);
    expect(await vault.collateralBalance(asset.target)).to.equal(49_500_000n);
    expect(await vault.collateralBalance(quote.target)).to.equal(49_500_000n);
    expect(await vault.cashBalance()).to.equal(50_000n);
    expect(await quote.balanceOf(vault.target)).to.equal(50_550_000n);
    expect(await quote.allowance(vault.target, executor.target)).to.equal(0);
    expect(await escrow.totalOwed()).to.equal(feesBefore);
  });

  it('routes future creator fees to an optional separate savings recipient', async function () {
    const state = await fixture();
    const { creator, investor, quote, asset, creation } = state;
    const vault = await launch(state);
    const escrow = await ethers.getContractAt('VaultFeeEscrow', await vault.feeEscrow());
    const savings = await deploy('VaultSavingsFixture', quote.target);
    const recipient = await deploy('VaultSavingsRecipient', quote.target, savings.target, creator.address);
    await escrow.setCreatorRecipient(recipient.target);
    await quote.connect(investor).approve(vault.target, 120n * USDC);
    await vault.connect(investor).depositQuote(98n * SHARE, 120n * USDC, creation.deadline);
    const fee = await escrow.owed(recipient.target, quote.target);
    expect(fee).to.be.greaterThan(0);
    expect(await escrow.owed(creator.address, quote.target)).to.equal(450_000n);
    await escrow.connect(investor).claimFor(recipient.target, quote.target);

    await expect(recipient.connect(investor).invest(fee, fee, creation.deadline))
      .to.be.revertedWithCustomError(recipient, 'Unauthorized');
    await expect(recipient.invest(fee, fee + 1n, creation.deadline))
      .to.be.revertedWithCustomError(recipient, 'InvalidInvestment');
    expect(await quote.balanceOf(recipient.target)).to.equal(fee);
    const reserve = 100n;
    await expect(recipient.invest(fee - reserve, fee - reserve, creation.deadline)).to.emit(recipient, 'Invested')
      .withArgs(fee - reserve, fee - reserve);
    expect(await savings.balanceOf(creator.address)).to.equal(fee - reserve);
    expect(await savings.balanceOf(vault.target)).to.equal(0);
    expect(await vault.collateralBalance(asset.target)).to.equal(196n * USDC);
    expect(await quote.allowance(recipient.target, savings.target)).to.equal(0);
    await expect(recipient.payCash(reserve)).to.emit(recipient, 'PaidCash').withArgs(reserve);
    expect(await quote.balanceOf(recipient.target)).to.equal(0);
  });

  it('settles a parent of two leaves in USDC with each layer charging its fee', async function () {
    const state = await fixture();
    const { quote, factory, creation, investor } = state;
    const fees = { ...feePreset, accumulationBps: 0 };
    const left = await launch(state, { fees, salt: ethers.id('left') });
    const right = await launch(state, { fees, salt: ethers.id('right'), assets: [quote.target] });
    const parent = await launch(state, {
      fees, salt: ethers.id('parent'), assets: [left.target, right.target], amounts: [98n * SHARE, 98n * SHARE],
      maxQuote: 205n * USDC,
    });
    expect(await parent.nestingDepth()).to.equal(1);
    expect(await parent.executionLegCount()).to.equal(2);
    expect(await parent.totalSupply()).to.equal(200n * SHARE);
    await expect(factory.createPortfolio({ ...creation, fees, salt: ethers.id('too-deep'),
      assets: [parent.target], amounts: [SHARE] })).to.be.revertedWithCustomError(parent, 'InvalidConfiguration');

    await quote.connect(investor).approve(parent.target, 205n * USDC);
    await expect(parent.connect(investor).depositQuote(200n * SHARE, 205n * USDC, creation.deadline)).to.emit(parent, 'Deposited')
      .withArgs(investor.address, 200n * SHARE, 204_081_633n, [98n * SHARE, 98n * SHARE]);
    await expect(parent.connect(investor).redeemQuote(200n * SHARE, 188_238_401n, creation.deadline))
      .to.be.revertedWithCustomError(parent, 'Slippage');
    expect(await left.balanceOf(parent.target)).to.equal(196n * SHARE);
    await expect(parent.connect(investor).redeemQuote(200n * SHARE, 188_238_400n, creation.deadline)).to.emit(parent, 'Redeemed')
      .withArgs(investor.address, 200n * SHARE, 188_238_400n, [98n * SHARE, 98n * SHARE]);
    expect(await left.balanceOf(investor.address)).to.equal(0);
    expect(await right.balanceOf(investor.address)).to.equal(0);
    expect(await quote.allowance(parent.target, left.target)).to.equal(0);
    expect(await quote.allowance(parent.target, right.target)).to.equal(0);
  });
});
