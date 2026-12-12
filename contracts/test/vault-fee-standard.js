const { expect } = require('chai');
const { ethers } = require('hardhat');

async function deploy(name, ...args) {
  const contract = await ethers.deployContract(name, args);
  await contract.waitForDeployment();
  return contract;
}

describe('Vault fee schedule', function () {
  it('matches Clanker v5 protocol charges within the total fee', async function () {
    const policy = await deploy('VaultFeePolicyHarness');
    const gross = 100_000_000n;
    const schedules = [
      [1_000_000, [1_000_000n, 500_000n, 150_000n, 350_000n]],
      [2_000_000, [2_000_000n, 500_000n, 450_000n, 1_050_000n]],
      [5_000_000, [5_000_000n, 500_000n, 1_350_000n, 3_150_000n]],
      [6_000_000, [6_000_000n, 600_000n, 1_620_000n, 3_780_000n]],
      [10_000_000, [10_000_000n, 1_000_000n, 2_700_000n, 6_300_000n]],
    ];
    for (const [rate, expected] of schedules) {
      expect(await policy.split(gross, rate, 7000)).to.deep.equal(expected);
    }
  });

  it('preserves the inclusive cap and allocates indivisible USDC units exactly', async function () {
    const policy = await deploy('VaultFeePolicyHarness');
    const rate = 2_000_000;
    expect(await policy.grossForPrincipal(98_000_000n, rate)).to.equal(100_000_000n);
    expect(await policy.grossForPrincipal(98_000_001n, rate)).to.equal(100_000_002n);
    expect(await policy.netFromGross(100_000_001n, rate)).to.equal(98_000_000n);
    expect(await policy.netFromGross(100_000_002n, rate)).to.equal(98_000_001n);
    expect(await policy.split(100_000_002n, rate, 7000)).to.deep.equal([
      2_000_001n, 500_000n, 450_000n, 1_050_001n,
    ]);
    expect(await policy.split(1n, rate, 0)).to.deep.equal([1n, 0n, 1n, 0n]);
    expect(await policy.split(1n, rate, 10_000)).to.deep.equal([1n, 0n, 0n, 1n]);
    expect(await policy.split(0n, rate, 7000)).to.deep.equal([0n, 0n, 0n, 0n]);
  });

  it('validates independent launch rates and the allocation weight', async function () {
    const policy = await deploy('VaultFeePolicyHarness');
    await policy.validate([1_000_000, 10_000_000, 7000]);
    await expect(policy.validate([999_999, 10_000_000, 7000]))
      .to.be.revertedWithCustomError(policy, 'InvalidFeeRate');
    await expect(policy.validate([1_000_000, 10_000_001, 7000]))
      .to.be.revertedWithCustomError(policy, 'InvalidFeeRate');
    await expect(policy.validate([1_000_000, 10_000_000, 10_001]))
      .to.be.revertedWithCustomError(policy, 'InvalidAccumulationWeight');
  });
});

async function escrowFixture() {
  const [vault, protocol, creator, admin, outsider, nextCreator] = await ethers.getSigners();
  const usdc = await deploy('FusionTestToken', 'USDC', 6);
  const escrow = await deploy('VaultFeeEscrow', usdc.target, vault.address, protocol.address, creator.address, admin.address);
  await usdc.mint(vault.address, 10_000_000n);
  return { vault, protocol, creator, admin, outsider, nextCreator, usdc, escrow };
}

describe('Vault fee escrow', function () {
  it('credits only actual funds transferred by the bound vault', async function () {
    const { usdc, escrow, protocol, creator, outsider } = await escrowFixture();
    await expect(escrow.connect(outsider).credit(500_000, 450_000))
      .to.be.revertedWithCustomError(escrow, 'Unauthorized');
    await usdc.transfer(escrow.target, 10);
    await expect(escrow.credit(500_000, 450_000)).to.be.reverted;
    expect(await escrow.totalOwed()).to.equal(0n);
    await usdc.approve(escrow.target, 950_000);
    const credit = escrow.credit(500_000, 450_000);
    await expect(credit).to.emit(escrow, 'Credited').withArgs(protocol.address, usdc.target, 500_000);
    await expect(credit).to.emit(escrow, 'Credited').withArgs(creator.address, usdc.target, 450_000);
    expect(await escrow.owed(protocol.address, usdc.target)).to.equal(500_000n);
    expect(await escrow.owed(protocol.address, ethers.ZeroAddress)).to.equal(0n);
    expect(await escrow.totalOwed()).to.equal(950_000n);
    expect(await usdc.balanceOf(escrow.target)).to.equal(950_010n);
  });

  it('limits claim redirection to the recipient and settles each liability once', async function () {
    const { usdc, escrow, protocol, creator, outsider } = await escrowFixture();
    await usdc.approve(escrow.target, 950_000);
    await escrow.credit(500_000, 450_000);
    await expect(escrow.connect(outsider).claimTo(usdc.target, outsider.address))
      .to.be.revertedWithCustomError(escrow, 'NothingToClaim');
    await expect(escrow.connect(outsider).claimFor(protocol.address, usdc.target))
      .to.emit(escrow, 'Claimed').withArgs(protocol.address, usdc.target, protocol.address, 500_000);
    await expect(escrow.connect(creator).claimTo(usdc.target, outsider.address))
      .to.emit(escrow, 'Claimed').withArgs(creator.address, usdc.target, outsider.address, 450_000);
    expect(await usdc.balanceOf(protocol.address)).to.equal(500_000n);
    expect(await usdc.balanceOf(outsider.address)).to.equal(450_000n);
    expect(await usdc.balanceOf(escrow.target)).to.equal(0n);
    expect(await escrow.totalOwed()).to.equal(0n);
    await expect(escrow.claimFor(protocol.address, usdc.target))
      .to.be.revertedWithCustomError(escrow, 'NothingToClaim');
  });

  it('rotates future creator payouts without changing earned balances', async function () {
    const { usdc, escrow, creator, admin, nextCreator } = await escrowFixture();
    await usdc.approve(escrow.target, 900_000);
    await escrow.credit(0, 450_000);
    await expect(escrow.connect(creator).setCreatorRecipient(nextCreator.address))
      .to.be.revertedWithCustomError(escrow, 'Unauthorized');
    await expect(escrow.connect(admin).setCreatorRecipient(ethers.ZeroAddress))
      .to.be.revertedWithCustomError(escrow, 'InvalidConfiguration');
    await expect(escrow.connect(admin).setCreatorRecipient(nextCreator.address))
      .to.emit(escrow, 'CreatorRecipientUpdated').withArgs(creator.address, nextCreator.address);
    await escrow.credit(0, 450_000);
    expect(await escrow.owed(creator.address, usdc.target)).to.equal(450_000n);
    expect(await escrow.owed(nextCreator.address, usdc.target)).to.equal(450_000n);
    expect(await escrow.totalOwed()).to.equal(900_000n);
  });
});
