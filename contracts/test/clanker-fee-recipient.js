const { expect } = require('chai');
const { ethers } = require('hardhat');

async function deploy(name, ...args) {
  const contract = await (await ethers.getContractFactory(name)).deploy(...args);
  return contract.waitForDeployment();
}

async function fixture() {
  const [beneficiary, keeper] = await ethers.getSigners();
  const settlement = await deploy('ClankerQuoteMock');
  const escrow = await deploy('ClankerFeeEscrowMock', ethers.ZeroAddress);
  const project = await deploy('FusionTestToken', 'Project', 18);
  const recipient = await deploy('ClankerFeeRecipient', project.target, escrow.target, settlement.target, beneficiary.address);
  return { beneficiary, keeper, settlement, escrow, project, recipient };
}

describe('Clanker USDC fee recipient', function () {
  it('forwards only a new claim and records earlier receipts separately', async function () {
    const { beneficiary, keeper, settlement, escrow, project, recipient } = await fixture();
    expect(await recipient.projectToken()).to.equal(project.target);

    await settlement.mint(escrow.target, 1500n);
    await escrow.credit(recipient.target, settlement.target, 500n);
    await escrow.connect(keeper).claimFor(recipient.target, settlement.target);
    await settlement.mint(recipient.target, 250n);
    await escrow.credit(recipient.target, settlement.target, 1000n);

    await expect(recipient.connect(keeper).claimAndForward()).to.emit(recipient, 'EscrowFeesForwarded')
      .withArgs(beneficiary.address, 1000n);
    expect(await settlement.balanceOf(beneficiary.address)).to.equal(1000n);
    expect(await settlement.balanceOf(recipient.target)).to.equal(750n);
    expect(await escrow.owed(recipient.target, settlement.target)).to.equal(0n);
    expect(await recipient.connect(keeper).claimAndForward.staticCall()).to.equal(0n);

    await expect(recipient.connect(keeper).forwardUnattributed()).to.emit(recipient, 'UnattributedCashForwarded')
      .withArgs(beneficiary.address, 750n);
    expect(await settlement.balanceOf(recipient.target)).to.equal(0n);
    expect(await settlement.balanceOf(beneficiary.address)).to.equal(1750n);
    expect(await settlement.balanceOf(keeper.address)).to.equal(0n);
  });

  it('rolls back an inexact claim even if the recipient already holds funds', async function () {
    const { beneficiary, keeper, settlement, escrow, recipient } = await fixture();
    await settlement.mint(recipient.target, 100n);
    await settlement.mint(escrow.target, 1500n);
    await escrow.credit(recipient.target, settlement.target, 1500n);
    await settlement.setTransferFee(true);

    await expect(recipient.connect(keeper).claimAndForward()).to.be.revertedWithCustomError(recipient, 'BalanceMismatch');
    expect(await escrow.owed(recipient.target, settlement.target)).to.equal(1500n);
    expect(await settlement.balanceOf(escrow.target)).to.equal(1500n);
    expect(await settlement.balanceOf(recipient.target)).to.equal(100n);
    expect(await settlement.balanceOf(beneficiary.address)).to.equal(0n);
  });

  it('keeps two project claims distinct and funds one savings strategy', async function () {
    const { beneficiary, keeper, settlement, escrow, project } = await fixture();
    const secondProject = await deploy('FusionTestToken', 'Second Project', 18);
    const savings = await deploy('VaultSavingsFixture', settlement.target);
    const strategy = await deploy('VaultSavingsRecipient', settlement.target, savings.target, beneficiary.address);
    const first = await deploy('ClankerFeeRecipient', project.target, escrow.target, settlement.target, strategy.target);
    const second = await deploy('ClankerFeeRecipient', secondProject.target, escrow.target, settlement.target, strategy.target);

    await settlement.mint(escrow.target, 3500n);
    await escrow.credit(first.target, settlement.target, 1000n);
    await escrow.credit(second.target, settlement.target, 2500n);
    await expect(first.connect(keeper).claimAndForward()).to.emit(first, 'EscrowFeesForwarded')
      .withArgs(strategy.target, 1000n);
    expect(await escrow.owed(second.target, settlement.target)).to.equal(2500n);
    await expect(second.connect(keeper).claimAndForward()).to.emit(second, 'EscrowFeesForwarded')
      .withArgs(strategy.target, 2500n);

    const { timestamp } = await ethers.provider.getBlock('latest');
    await strategy.connect(beneficiary).invest(3500n, 3500n, timestamp + 60);
    expect(await savings.balanceOf(beneficiary.address)).to.equal(3500n);
    expect(await settlement.balanceOf(strategy.target)).to.equal(0n);
  });
});
