const { expect } = require('chai');
const { ethers } = require('hardhat');

async function fixture() {
  const [allocator, stranger] = await ethers.getSigners();
  const usdc = await ethers.deployContract('FusionTestToken', ['USDC', 6]);
  const savings = await ethers.deployContract('AvantisStrategyFixture', [usdc]);
  const strategy = await ethers.deployContract('AvantisStrategy', [usdc, savings, allocator]);
  await usdc.mint(allocator, 1_000_000);
  const deadline = (await ethers.provider.getBlock('latest')).timestamp + 3600;
  return { allocator, stranger, usdc, savings, strategy, deadline };
}

async function state({ allocator, usdc, savings, strategy }) {
  return Promise.all([
    usdc.balanceOf(allocator), usdc.balanceOf(strategy), usdc.balanceOf(savings),
    usdc.allowance(allocator, strategy), usdc.allowance(strategy, savings),
    savings.balanceOf(strategy), savings.totalSupply(),
    strategy.accountedShares(), strategy.costBasis(), strategy.realizedCost(), strategy.realizedProceeds(),
  ]);
}

describe('AvantisStrategy', function () {
  it('binds one allocator and a six-decimal vault with the matching settlement asset', async function () {
    const { allocator, stranger, usdc, savings, strategy } = await fixture();
    expect(await strategy.allocator()).to.equal(allocator.address);
    expect(await strategy.settlement()).to.equal(usdc.target);
    expect(await strategy.savings()).to.equal(savings.target);
    const wrong = await ethers.deployContract('FusionTestToken', ['OTHER', 18]);
    const wrongVault = await ethers.deployContract('VaultSavingsFixture', [wrong]);
    for (const args of [
      [usdc, savings, ethers.ZeroAddress], [usdc, stranger, allocator],
      [usdc, wrongVault, allocator], [wrong, wrongVault, allocator],
    ]) {
      await expect(ethers.deployContract('AvantisStrategy', args))
        .to.be.revertedWithCustomError(strategy, 'InvalidConfiguration');
    }
  });

  it('limits deposits and redemptions to the paired allocator and never credits donations', async function () {
    const { allocator, stranger, usdc, savings, strategy, deadline } = await fixture();
    await usdc.mint(strategy, 900);
    await usdc.mint(stranger, 50);
    await usdc.connect(stranger).approve(savings, 50);
    await savings.connect(stranger).deposit(50, strategy);
    await expect(strategy.connect(stranger).invest(100, 100, deadline))
      .to.be.revertedWithCustomError(strategy, 'Unauthorized');
    await expect(strategy.invest(100, 100, deadline)).to.be.revertedWithCustomError(usdc, 'ERC20InsufficientAllowance');
    await usdc.approve(strategy, 100);
    await expect(strategy.invest(100, 100, deadline)).to.emit(strategy, 'Invested').withArgs(100, 100);
    expect(await usdc.allowance(allocator, strategy)).to.equal(0);
    expect(await usdc.allowance(strategy, savings)).to.equal(0);
    expect(await savings.balanceOf(strategy)).to.equal(150);
    expect(await strategy.accountedShares()).to.equal(100);
    await expect(strategy.connect(stranger).unwind(100, 100, deadline))
      .to.be.revertedWithCustomError(strategy, 'Unauthorized');
    await expect(strategy.unwind(101, 1, deadline)).to.be.revertedWithCustomError(strategy, 'InvalidAmount');
    await strategy.unwind(100, 100, deadline);
    expect(await usdc.balanceOf(allocator)).to.equal(1_000_000);
    expect(await usdc.balanceOf(strategy)).to.equal(900);
    expect(await savings.balanceOf(strategy)).to.equal(50);
    expect(await strategy.accountedShares()).to.equal(0);
    expect(await strategy.costBasis()).to.equal(0);
  });

  it('tracks partial exits after price changes and clears indivisible cost on the last exit', async function () {
    const { allocator, usdc, savings, strategy, deadline } = await fixture();
    await usdc.approve(strategy, 201);
    await strategy.invest(100, 100, deadline);
    await usdc.mint(savings, 101);
    await strategy.invest(101, 50, deadline);
    expect(await strategy.costBasis()).to.equal(201);
    expect(await strategy.accountedShares()).to.equal(150);
    await expect(strategy.unwind(49, 98, deadline)).to.emit(strategy, 'Unwound').withArgs(49, 98, 65);
    expect(await strategy.realizedProceeds()).to.equal(98);
    expect(await strategy.realizedCost()).to.equal(65);
    expect(await strategy.accountedShares()).to.equal(101);
    expect(await strategy.costBasis()).to.equal(136);
    await expect(strategy.unwind(101, 202, deadline)).to.emit(strategy, 'Unwound').withArgs(101, 202, 136);
    expect(await strategy.realizedProceeds()).to.equal(300);
    expect(await strategy.realizedCost()).to.equal(201);
    expect(await strategy.accountedShares()).to.equal(0);
    expect(await strategy.costBasis()).to.equal(0);
    expect(await usdc.balanceOf(allocator)).to.equal(1_000_099);
  });

  it('rejects stale exit quotes and records only the net proceeds after an exit charge', async function () {
    const setup = await fixture();
    const { allocator, usdc, savings, strategy, deadline } = setup;
    await usdc.approve(strategy, 1_000);
    await strategy.invest(1_000, 1_000, deadline);
    const quoted = await savings.previewRedeem(1_000);
    await savings.setExitFee(7);
    expect(await savings.convertToAssets(1_000)).to.equal(quoted);
    const before = await state(setup);
    await expect(strategy.unwind(1_000, quoted, deadline)).to.be.revertedWithCustomError(strategy, 'MinimumNotMet');
    expect(await state(setup)).to.deep.equal(before);
    await strategy.unwind(1_000, 993, deadline);
    expect(await strategy.realizedCost()).to.equal(1_000);
    expect(await strategy.realizedProceeds()).to.equal(993);
    expect(await usdc.balanceOf(allocator)).to.equal(999_993);
  });

  it('checks deadlines, capacity, amounts and executable minima before entering the venue', async function () {
    const setup = await fixture();
    const { usdc, savings, strategy, deadline } = setup;
    await usdc.approve(strategy, 200);
    await strategy.invest(100, 100, deadline);
    const before = await state(setup);
    await savings.setFault(1); // Any attempted settlement now reverts with VenueUnavailable.
    for (const name of ['invest', 'unwind']) {
      await savings.setCapacity(0, 0);
      await expect(strategy[name](100, 1, deadline)).to.be.revertedWithCustomError(strategy, 'CapacityExceeded');
      await savings.setCapacity(100, 100);
      await expect(strategy[name](100, 1, 0)).to.be.revertedWithCustomError(strategy, 'Expired');
      await expect(strategy[name](0, 1, deadline)).to.be.revertedWithCustomError(strategy, 'InvalidAmount');
      await expect(strategy[name](100, 0, deadline)).to.be.revertedWithCustomError(strategy, 'InvalidAmount');
      await expect(strategy[name](100, 101, deadline)).to.be.revertedWithCustomError(strategy, 'MinimumNotMet');
    }
    expect(await state(setup)).to.deep.equal(before);
  });

  for (const [fault, label, error] of [
    [1, 'venue refusal', 'VenueUnavailable'],
    [2, 'actual output below the minimum', 'MinimumNotMet'],
    [3, 'wrong returned amount', 'BalanceMismatch'],
    [4, 'unexpected input debit', 'BalanceMismatch'],
  ]) {
    it('rolls back deposits and redemptions on ' + label, async function () {
      const setup = await fixture();
      const { usdc, savings, strategy, deadline } = setup;
      await usdc.approve(strategy, 200);
      await strategy.invest(100, 100, deadline);
      await savings.setFault(fault);
      const before = await state(setup);
      for (const name of ['invest', 'unwind']) {
        await expect(strategy[name](100, 100, deadline))
          .to.be.revertedWithCustomError(fault === 1 ? savings : strategy, error);
        expect(await state(setup)).to.deep.equal(before);
      }
    });
  }
});
