const { expect } = require('chai');
const { ethers } = require('hardhat');

describe('ClankerVaultExecution', function () {
  const zero = ethers.ZeroAddress;
  const quantity = 20_000_000n;
  let owner, investor, usdc, stock, pool, aero, stockExecutor, router, deadline;

  async function deploy(name, ...args) {
    const contract = await ethers.deployContract(name, args);
    await contract.waitForDeployment();
    return contract;
  }

  beforeEach(async function () {
    [owner, investor] = await ethers.getSigners();
    usdc = await deploy('ExecutionTestToken', 'USDC', 6);
    stock = await deploy('ExecutionTestToken', 'NVDAc', 8);
    aero = await deploy('VaultCLFactoryMock');
    pool = await deploy('VaultCLPoolMock', usdc.target, stock.target);
    await aero.setPool(usdc.target, stock.target, 10, pool.target);
    stockExecutor = await deploy('AeroStockExecutor', aero.target, usdc.target, [stock.target], [pool.target]);
    router = await deploy('ClankerVaultExecution', usdc.target, stockExecutor.target, zero, zero, [], []);
    deadline = (await ethers.provider.getBlock('latest')).timestamp + 300;
    for (const recipient of [pool.target, investor.address]) await usdc.mint(recipient, 100_000_000n);
    await stock.mint(pool.target, 100_000_000n);
    await usdc.connect(investor).approve(router.target, 40_000_000n);
  });

  it('round-trips the configured stock, refunds its unused cap, and leaves original balances and no approvals', async function () {
    await usdc.mint(router.target, 7);
    await stock.mint(router.target, 9);
    const quoteStart = await usdc.balanceOf(investor.address);
    expect(await router.assetKind(stock.target)).to.equal(1n);
    expect(await router.stockPool(stock.target)).to.equal(pool.target);
    expect(await router.isAssetSupported(usdc.target)).to.equal(false);
    await router.connect(investor).exactOutput(stock.target, quantity, 40_000_000n, owner.address, deadline);
    expect(quoteStart - await usdc.balanceOf(investor.address)).to.equal(quantity);
    expect(await stock.balanceOf(owner.address)).to.equal(quantity);
    expect(await usdc.allowance(router.target, stockExecutor.target)).to.equal(0);

    await stock.approve(router.target, quantity);
    await router.sell(stock.target, quantity, quantity, investor.address, deadline);
    expect(await usdc.balanceOf(investor.address)).to.equal(quoteStart);
    expect(await stock.balanceOf(owner.address)).to.equal(0);
    expect(await stock.allowance(router.target, stockExecutor.target)).to.equal(0);
    expect(await usdc.balanceOf(router.target)).to.equal(7);
    expect(await stock.balanceOf(router.target)).to.equal(9);
  });

  it('fails atomically on caps, a partial fill, a missing route identity, or an expired trade', async function () {
    const bound = router.connect(investor);
    const buy = (cap, until = deadline) => bound.exactOutput(stock.target, quantity, cap, investor.address, until);
    const before = await usdc.balanceOf(investor.address);
    await expect(buy(quantity - 1n)).to.be.revertedWithCustomError(stockExecutor, 'Slippage');
    await pool.setPartialFill(true);
    await expect(buy(40_000_000n)).to.be.revertedWithCustomError(stockExecutor, 'Slippage');
    await expect(buy(40_000_000n, 1)).to.be.revertedWithCustomError(router, 'InvalidExecution');
    await aero.setPool(usdc.target, stock.target, 10, zero);
    await expect(buy(40_000_000n)).to.be.revertedWithCustomError(stockExecutor, 'InvalidPool');
    expect(await usdc.balanceOf(investor.address)).to.equal(before);
    expect(await stock.balanceOf(investor.address)).to.equal(0);
    expect(await usdc.allowance(investor.address, router.target)).to.equal(40_000_000n);
  });

  it('enforces the sale minimum and rejects stock routes on a settlement-only deployment', async function () {
    const cashOnly = await deploy('ClankerVaultExecution', usdc.target, zero, zero, zero, [], []);
    expect(await cashOnly.isAssetSupported(stock.target)).to.equal(false);
    await expect(cashOnly.exactOutput(stock.target, quantity, quantity, owner.address, deadline))
      .to.be.revertedWithCustomError(cashOnly, 'InvalidExecution');
    await stock.mint(investor.address, quantity);
    await stock.connect(investor).approve(router.target, quantity);
    await expect(router.connect(investor).sell(stock.target, quantity, quantity + 1n, investor.address, deadline))
      .to.be.revertedWithCustomError(stockExecutor, 'Slippage');
    expect(await stock.balanceOf(investor.address)).to.equal(quantity);
  });
});
