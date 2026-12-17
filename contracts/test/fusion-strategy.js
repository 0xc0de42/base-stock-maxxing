const { expect } = require('chai');
const { ethers } = require('hardhat');
const { feeOracle } = require('../../scripts/contracts/strategy-fork-oracle.cts');

// Basket, creator, Avantis, then two reserved legacy V6 slots that must stay zero.
const split = [4000n, 1000n, 5000n, 0n, 0n];
const rate = 2_000_000n;
const cap = 5_000_000n;
const seedShares = 4_900_000n * 10n ** 12n;
const threshold = 1000n;
const maxAmount = 40000n;

async function deploy(name, ...args) {
  const contract = await ethers.deployContract(name, args);
  return contract.waitForDeployment();
}

async function fixture() {
  const [creator, buyer, protocol, operator, guardian] = await ethers.getSigners();
  const quote = await deploy('FusionTestToken', 'USDC', 6);
  const stock = await deploy('FusionTestToken', 'STOCK', 6);
  const executor = await deploy('ClankerVaultExecutionMock', quote.target, stock.target);
  const savings = await deploy('AvantisStrategyFixture', quote.target);
  const args = [quote.target, executor.target, protocol.address, operator.address, guardian.address,
    savings.target, threshold, maxAmount];
  const factory = await deploy('FusionStrategyFactory', ...args);
  for (const recipient of [creator.address, buyer.address, executor.target]) {
    await quote.mint(recipient, cap * 100n);
  }
  await stock.mint(executor.target, cap * 100n);
  await quote.approve(factory.target, ethers.MaxUint256);
  const { timestamp } = await ethers.provider.getBlock('latest');
  const creation = {
    name: 'Test v6', symbol: 'SIX', metadataURI: 'ipfs://example', salt: ethers.id('first'),
    assets: [stock.target], amounts: [4_900_000n], maxQuote: cap, deadline: timestamp + 5000,
    fees: { depositRate: rate, withdrawalRate: rate, accumulationBps: split[0] },
  };
  return { creator, buyer, protocol, operator, guardian, quote, stock, executor, factory, creation, savings, args };
}

async function launch({ creator, factory, creation }, weights = split, changes = {}) {
  const request = { ...creation, fees: { ...creation.fees, accumulationBps: weights[0] }, ...changes };
  const predicted = await factory.predictVault(creator.address, request.salt);
  const tx = await factory.createPortfolio(request, weights);
  const vault = await ethers.getContractAt('FusionStrategyVault', predicted);
  const allocator = await ethers.getContractAt('FusionFeeAllocator', await vault.allocator());
  const escrow = await ethers.getContractAt('VaultFeeEscrow', await vault.feeEscrow());
  return { vault, allocator, escrow, tx };
}

async function ledger(allocator) {
  return Promise.all([0, 1, 2].map(route => allocator.idle(route)));
}

function checkPreview([fee, strategies], expected) {
  const { totalFee, protocol, basket, creator, avantis } = expected;
  expect(fee).to.deep.equal([totalFee, protocol, creator, basket]);
  expect(strategies).to.deep.equal([avantis, 0n, 0n]);
  expect(totalFee).to.equal(protocol + basket + creator + avantis);
}

describe('Fusion strategy v6 fee settlement', function () {
  it('binds the seed allocation to the predicted shares, distinct from escrow and backing', async function () {
    const state = await fixture();
    const { factory, creator, protocol, operator, guardian, savings, quote, stock } = state;
    const before = await quote.balanceOf(creator.address);
    const { vault, allocator, escrow, tx } = await launch(state);
    expect(await factory.executionVersion()).to.equal(6n);
    expect(await factory.vaultOf(vault.target)).to.equal(vault.target);
    expect(await factory.isVault(vault.target)).to.equal(true);
    expect(await factory.routeConfig()).to.deep.equal([operator.address, guardian.address, savings.target,
      [ethers.ZeroAddress, ethers.ZeroAddress, ethers.ZeroAddress], [threshold, 0n, 0n], [maxAmount, 0n, 0n], [0n, 0n]]);
    expect(await vault.creator()).to.equal(creator.address);
    expect(await allocator.vault()).to.equal(vault.target);
    expect(await allocator.settlement()).to.equal(quote.target);
    expect(await allocator.routeConfigHash()).not.to.equal(ethers.ZeroHash);
    await expect(tx).to.emit(allocator, 'Configured').withArgs(vault.target, await allocator.routeConfigHash(),
      quote.target, split, await allocator.avantis(), ethers.ZeroAddress);
    await expect(tx).to.emit(vault, 'FeeAllocated')
      .withArgs(creator.address, true, cap, 100000n, 25000n, 30000n, 7500n, 37500n, 0n, 0n);
    expect(before - await quote.balanceOf(creator.address)).to.equal(cap);
    expect(await vault.balanceOf(creator.address)).to.equal(seedShares);
    expect(await vault.collateralBalance(stock.target)).to.equal(4_900_000n);
    expect(await vault.cashBalance()).to.equal(30000n);
    expect(await quote.balanceOf(vault.target)).to.equal(30000n);
    expect(await escrow.owed(protocol.address, quote.target)).to.equal(25000n);
    expect(await escrow.owed(creator.address, quote.target)).to.equal(7500n);
    expect(await quote.balanceOf(escrow.target)).to.equal(32500n);
    expect(await ledger(allocator)).to.deep.equal([37500n, 0n, 0n]);
    expect(await quote.balanceOf(allocator.target)).to.equal(37500n);
    for (const target of [escrow.target, allocator.target, state.executor.target]) {
      expect(await quote.allowance(vault.target, target)).to.equal(0n);
    }
    await expect(vault.bind(allocator.target)).to.be.revertedWithCustomError(vault, 'Unauthorized');
    await expect(allocator.credit([1, 0, 0])).to.be.revertedWithCustomError(allocator, 'Unauthorized');
    // A donation cannot fund a credit on behalf of a vault without its allowance.
    await quote.transfer(allocator.target, 50n);
    await expect(ethers.provider.call({ from: vault.target, to: allocator.target,
      data: allocator.interface.encodeFunctionData('credit', [[1, 0, 0]]) })).to.be.reverted;
    expect(await ledger(allocator)).to.deep.equal([37500n, 0n, 0n]);
  });

  it('rejects invalid launch caps, asset admission, expiry, weights and unavailable routes atomically', async function () {
    const state = await fixture();
    const { creator, quote, factory, creation, args } = state;
    const predicted = await factory.predictVault(creator.address, creation.salt);
    const before = await quote.balanceOf(creator.address);
    for (const change of [{ maxQuote: cap + 1n }, { deadline: 1 }, { maxQuote: cap - 1n },
      { assets: [state.savings.target] }, { fees: { ...creation.fees, accumulationBps: 9999 } }]) {
      await expect(factory.createPortfolio({ ...creation, ...change }, split)).to.be.reverted;
    }
    // Reserved legacy slots cannot receive weight, even when the total is valid.
    for (const invalid of [[4000, 999, 5000, 0, 0], [4000, 1000, 4999, 1, 0], [4000, 1000, 3500, 1500, 0],
      [4000, 1000, 3500, 0, 1500], [4000, 65535, 0, 0, 0]]) {
      await expect(factory.createPortfolio(creation, invalid)).to.be.reverted;
    }
    expect(await factory.isVault(predicted)).to.equal(false);
    expect(await ethers.provider.getCode(predicted)).to.equal('0x');
    expect(await quote.balanceOf(creator.address)).to.equal(before);
    for (const [index, bad] of [[6, 0], [7, threshold - 1n]]) {
      const unsupported = await deploy('FusionStrategyFactory', ...args.with(index, bad));
      await quote.approve(unsupported.target, cap);
      await expect(unsupported.createPortfolio(creation, split)).to.be.reverted;
    }
    for (const index of [3, 4]) {
      await expect(deploy('FusionStrategyFactory', ...args.with(index, ethers.ZeroAddress)))
        .to.be.revertedWithCustomError(factory, 'InvalidCreation');
    }
  });

  it('requires every reserved legacy route slot to be zero', async function () {
    const { quote, operator, guardian, savings } = await fixture();
    const Allocator = await ethers.getContractFactory('FusionFeeAllocator');
    const routes = { operator: operator.address, guardian: guardian.address, avUSDC: savings.target,
      reservedAddresses: [ethers.ZeroAddress, ethers.ZeroAddress, ethers.ZeroAddress],
      thresholds: [threshold, 0n, 0n], maxAmounts: [maxAmount, 0n, 0n], reservedFees: [0n, 0n] };
    const create = (changes, weights = split) =>
      Allocator.deploy(quote.target, quote.target, weights, { ...routes, ...changes });
    const allocator = await (await create({})).waitForDeployment();
    expect(await allocator.avantis()).not.to.equal(ethers.ZeroAddress);
    const someone = operator.address;
    for (const changes of [
      { reservedAddresses: [someone, ethers.ZeroAddress, ethers.ZeroAddress] },
      { reservedAddresses: [ethers.ZeroAddress, someone, ethers.ZeroAddress] },
      { reservedAddresses: [ethers.ZeroAddress, ethers.ZeroAddress, someone] },
      { thresholds: [threshold, 1n, 0n] }, { thresholds: [threshold, 0n, 1n] },
      { maxAmounts: [maxAmount, 1n, 0n] }, { maxAmounts: [maxAmount, 0n, 1n] },
      { reservedFees: [1n, 0n] }, { reservedFees: [0n, 1n] },
    ]) await expect(create(changes)).to.be.revertedWithCustomError(Allocator, 'InvalidConfiguration');
    for (const weights of [[0, 9999, 0, 1, 0], [0, 9999, 0, 0, 1]]) {
      await expect(create({}, weights)).to.be.revertedWithCustomError(Allocator, 'InvalidConfiguration');
    }
  });

  it('refunds unused seed, rotates only future creator claims and isolates a second launch', async function () {
    const state = await fixture();
    const { creator, buyer, quote, creation } = state;
    const { allocator, escrow, vault } = await launch(state);
    const before = await quote.balanceOf(creator.address);
    const control = await launch(state, [0n, 10000n, 0n, 0n, 0n], {
      salt: ethers.id('control'), amounts: [2_450_000n],
    });
    expect(before - await quote.balanceOf(creator.address)).to.equal(cap / 2n);
    expect(await control.allocator.avantis()).to.equal(ethers.ZeroAddress);
    await escrow.setCreatorRecipient(buyer.address);
    await quote.connect(buyer).approve(vault.target, 2n * cap);
    const buy = vault.connect(buyer).depositQuote;
    const spent = await buy.staticCall(seedShares, 2n * cap, creation.deadline);
    const expected = feeOracle(spent, rate, split);
    checkPreview(await vault.previewAllocation(spent, true, 0), expected);
    const buyerBefore = await quote.balanceOf(buyer.address);
    await buy(seedShares, 2n * cap, creation.deadline);
    expect(buyerBefore - await quote.balanceOf(buyer.address)).to.equal(spent);
    expect(await vault.balanceOf(buyer.address)).to.equal(seedShares);
    expect(await vault.cashBalance()).to.equal(60000n + expected.basket);
    expect(await escrow.owed(creator.address, quote.target)).to.equal(7500n);
    expect(await escrow.owed(buyer.address, quote.target)).to.equal(expected.creator);
    await escrow.claimFor(creator.address, quote.target);
    await escrow.claimFor(buyer.address, quote.target);
    expect(await ledger(allocator)).to.deep.equal([37500n + expected.avantis, 0n, 0n]);
    expect(await control.escrow.owed(creator.address, quote.target)).to.equal(37500n);
    expect(await ledger(control.allocator)).to.deep.equal([0n, 0n, 0n]);
  });

  it('enforces direct and expanded limits independently and rolls back a child sale failure', async function () {
    const state = await fixture();
    const { factory, quote, stock, executor, creator, creation } = state;
    const assets = [stock.target];
    for (let i = 1; i < 10; i++) {
      const token = await deploy('FusionTestToken', 'EXTRA' + i, 6);
      await token.mint(executor.target, cap * 100n);
      await executor.addAsset(token.target);
      assets.push(token.target);
    }
    const launchLeaf = salt => launch(state, split, { salt: ethers.id(salt), assets, amounts: assets.map(() => 200000n) });
    const first = await launchLeaf('firstTen');
    const second = await launchLeaf('secondTen');
    const pair = [first.vault.target, second.vault.target];
    const actual = await launch(state, split, {
      salt: ethers.id('twenty'), assets: pair, amounts: pair.map(() => 10n ** 18n),
    });
    expect(await actual.vault.executionLegCount()).to.equal(20n);
    const before = await quote.balanceOf(creator.address);
    for (const invalid of [[...assets, quote.target], [...pair, quote.target]]) {
      const request = { ...creation, assets: invalid, amounts: invalid.map(() => 10000n) };
      await expect(factory.createPortfolio(request, split)).to.be.revertedWithCustomError(actual.vault, 'InvalidConfiguration');
      expect(await quote.balanceOf(creator.address)).to.equal(before);
    }
    const supply = await actual.vault.totalSupply();
    const exit = () => actual.vault.redeemQuote(supply, 1, creation.deadline);
    await executor.setSellDisabled(true);
    await expect(exit()).to.be.revertedWithCustomError(executor, 'InvalidTrade');
    expect(await actual.vault.balanceOf(creator.address)).to.equal(supply);
    expect(await first.vault.balanceOf(actual.vault.target)).to.equal(10n ** 18n);
    expect(await quote.balanceOf(creator.address)).to.equal(before);
    await executor.setSellDisabled(false);
    await exit();
    expect(await actual.vault.closed()).to.equal(true);
  });

  it('settles nested fee events independently, rejecting a third layer', async function () {
    const state = await fixture();
    const child = await launch(state);
    const parent = await launch(state, split, { salt: ethers.id('parent'), assets: [child.vault.target],
      amounts: [seedShares / 2n] });
    expect(await parent.vault.nestingDepth()).to.equal(1n);
    expect(await child.vault.balanceOf(parent.vault.target)).to.equal(seedShares / 2n);
    expect(await child.allocator.idle(0)).to.be.greaterThan(37500n);
    expect(await parent.allocator.idle(0)).to.be.greaterThan(0n);
    await expect(state.factory.createPortfolio({ ...state.creation, salt: ethers.id('third'),
      assets: [parent.vault.target], amounts: [seedShares / 4n] }, split))
      .to.be.revertedWithCustomError(parent.vault, 'InvalidConfiguration');
    const tx = parent.vault.redeemQuote(await parent.vault.totalSupply(), 1, state.creation.deadline);
    await expect(tx).to.emit(child.vault, 'FeeAllocated').and.to.emit(parent.vault, 'FeeAllocated');
    expect(await child.vault.totalSupply()).to.equal(seedShares);
    expect(await parent.vault.closed()).to.equal(true);
  });

  it('enforces local limits and pauses, unwinds during pause and after final exit', async function () {
    const state = await fixture();
    const { quote, savings, operator, guardian, creation: { deadline } } = state;
    const { vault, allocator, escrow } = await launch(state);
    const manager = allocator.connect(operator);
    const guard = allocator.connect(guardian);
    const strategy = await ethers.getContractAt('AvantisStrategy', await allocator.avantis());
    await expect(allocator.invest(1000, 1, deadline)).to.be.revertedWithCustomError(allocator, 'Unauthorized');
    await expect(allocator.unwind(1, 1, deadline)).to.be.revertedWithCustomError(allocator, 'Unauthorized');
    await expect(manager.setPaused(0, true)).to.be.revertedWithCustomError(allocator, 'Unauthorized');
    for (const route of [1, 2, 3]) {
      await expect(guard.setPaused(route, true)).to.be.revertedWithCustomError(allocator, 'InvalidRoute');
    }
    await expect(manager.invest(threshold - 1n, 1, deadline)).to.be.revertedWithCustomError(allocator, 'InvalidAmount');
    await expect(manager.invest(maxAmount + 1n, 1, deadline)).to.be.revertedWithCustomError(allocator, 'InvalidAmount');
    await manager.invest(30000, 30000, deadline);
    expect(await strategy.accountedShares()).to.equal(30000n);
    expect(await quote.allowance(allocator.target, strategy.target)).to.equal(0n);
    expect(await allocator.idle(0)).to.equal(7500n);
    // A donation does not raise the spendable route budget.
    await quote.transfer(allocator.target, 10000);
    await expect(manager.invest(7501, 1, deadline)).to.be.revertedWithCustomError(allocator, 'InvalidAmount');
    await guard.setPaused(0, true);
    await expect(manager.invest(1000, 1, deadline)).to.be.revertedWithCustomError(allocator, 'InactiveRoute');
    await savings.setExitFee(50n);
    await manager.unwind(3000, 2950, deadline);
    expect(await allocator.idle(0)).to.equal(10450n);
    expect(await strategy.realizedProceeds()).to.equal(2950n);
    expect(await strategy.costBasis()).to.equal(27000n);
    expect(await vault.cashBalance()).to.equal(30000n);
    expect(await escrow.totalOwed()).to.equal(32500n);
    await vault.redeemQuote(seedShares, 1, deadline);
    expect(await vault.closed()).to.equal(true);
    const remaining = await allocator.idle(0);
    await guard.setPaused(0, false);
    await expect(manager.invest(1000, 1, deadline)).to.be.revertedWithCustomError(allocator, 'InactiveRoute');
    const proceeds = await savings.previewRedeem(27000);
    await manager.unwind(27000, proceeds, deadline);
    expect(await strategy.costBasis()).to.equal(0n);
    expect(await allocator.idle(0)).to.equal(remaining + proceeds);
    expect(await ledger(allocator)).to.deep.equal([remaining + proceeds, 0n, 0n]);
    expect(await quote.balanceOf(allocator.target)).to.equal(remaining + proceeds + 10000n);
  });

  it('keeps buys and sells available during venue failure and route pauses', async function () {
    const state = await fixture();
    const { creator, buyer, quote, guardian, operator, savings, creation: { deadline } } = state;
    const { vault, allocator, escrow } = await launch(state);
    await savings.setFault(1);
    await expect(allocator.connect(operator).invest(1000, 1, deadline))
      .to.be.revertedWithCustomError(savings, 'VenueUnavailable');
    expect(await allocator.idle(0)).to.equal(37500n);
    expect(await quote.allowance(allocator.target, await allocator.avantis())).to.equal(0n);
    await allocator.connect(guardian).setPaused(0, true);
    await quote.connect(buyer).approve(vault.target, cap);
    await vault.connect(buyer).depositQuote(seedShares / 2n, cap, deadline);
    for (const [holder, shares, closing] of [[buyer, seedShares / 2n, false], [creator, seedShares, true]]) {
      const previousIdle = await ledger(allocator);
      const previousClaim = await escrow.owed(creator.address, quote.target);
      const previousBalance = await quote.balanceOf(holder.address);
      const [principal] = await vault.previewRedeem(shares);
      const gross = principal + await vault.previewCash(shares, false);
      const expected = feeOracle(gross, rate, split, closing);
      const preview = await vault.previewAllocation(gross, false, shares);
      checkPreview(preview, expected);
      expect(await vault.previewExitFee(gross, shares)).to.deep.equal(preview[0]);
      const tx = vault.connect(holder).redeemQuote(shares, gross - expected.totalFee, deadline);
      await expect(tx).to.emit(vault, 'FeeAllocated').withArgs(holder.address, false, gross,
        expected.totalFee, expected.protocol, expected.basket, expected.creator, expected.avantis, 0n, 0n);
      expect(await quote.balanceOf(holder.address) - previousBalance).to.equal(gross - expected.totalFee);
      expect(await escrow.owed(creator.address, quote.target)).to.equal(previousClaim + expected.creator);
      expect(await ledger(allocator)).to.deep.equal(previousIdle.map((value, i) => value + preview[1][i]));
      expect(await vault.closed()).to.equal(closing);
    }
    expect(await quote.balanceOf(vault.target)).to.equal(0n);
    expect(await vault.cashBalance()).to.equal(0n);
    expect(await vault.totalSupply()).to.equal(0n);
    await expect(vault.depositQuote(seedShares, cap, deadline)).to.be.revertedWithCustomError(vault, 'Inactive');
  });

  it('matches an independent integer oracle across rates, sparse weights, dust and closeout', async function () {
    const state = await fixture();
    const schedules = [
      [10000n, 0n, 0n, 0n, 0n], [0n, 0n, 10000n, 0n, 0n], [0n, 10000n, 0n, 0n, 0n], [3456n, 2345n, 4199n, 0n, 0n],
      [1n, 1n, 9998n, 0n, 0n], [9999n, 0n, 1n, 0n, 0n], [9999n, 1n, 0n, 0n, 0n], split,
    ];
    let seed = 42n;
    function sample(max) {
      seed = (seed * 1664525n + 1013904223n) % (1n << 32n);
      return seed % max;
    }
    for (let i = 0; i < 5; i++) {
      const cuts = [0n, 10000n, sample(10001n), sample(10001n)].sort((a, b) => Number(a - b));
      schedules.push([...cuts.slice(1).map((value, index) => value - cuts[index]), 0n, 0n]);
    }
    for (const [i, weights] of schedules.entries()) {
      const depositRate = i === 0 ? 1_000_000n : 1_000_000n + sample(9_000_001n);
      const withdrawalRate = i === 1 ? 10_000_000n : 1_000_000n + sample(9_000_001n);
      const { vault, allocator, escrow } = await launch(state, weights, {
        salt: ethers.id('oracle-' + i), fees: { depositRate, withdrawalRate, accumulationBps: weights[0] },
        amounts: [4_000_000n + sample(499999n)],
      });
      const supply = await vault.totalSupply();
      for (const gross of [0n, 1n, 101n, cap, ethers.MaxUint256, sample(100000n), sample(1000000000n)]) {
        const deposit = await vault.previewAllocation(gross, true, 0);
        checkPreview(deposit, feeOracle(gross, depositRate, weights));
        expect(await vault.previewFee(gross, true)).to.deep.equal(deposit[0]);
        checkPreview(await vault.previewAllocation(gross, false, 1), feeOracle(gross, withdrawalRate, weights));
        checkPreview(await vault.previewAllocation(gross, false, supply), feeOracle(gross, withdrawalRate, weights, true));
      }
      const gross = await vault.cashBalance() + await vault.collateralBalance(state.stock.target);
      const expected = feeOracle(gross, withdrawalRate, weights, true);
      const previousIdle = await ledger(allocator);
      const before = await escrow.owed(state.creator.address, state.quote.target);
      await vault.redeemQuote(supply, gross - expected.totalFee, state.creation.deadline);
      expect(await vault.cashBalance()).to.equal(0n);
      expect(await escrow.owed(state.creator.address, state.quote.target)).to.equal(before + expected.creator);
      expect(await ledger(allocator)).to.deep.equal([previousIdle[0] + expected.avantis, 0n, 0n]);
    }
  });
});
