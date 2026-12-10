const { expect } = require('chai');
const { ethers, artifacts } = require('hardhat');
const managerArtifact = require('@uniswap/v4-core/out/PoolManager.sol/PoolManager.json');
const v3FactoryArtifact = require('./fixtures/UniswapV3Factory.json');
const { buildPlan, predictVaultLocal, scopedSalt } = require('../../scripts/contracts/plan-clanker.cjs');
const W = 10n ** 18n;
const Q = 10n ** 6n;
async function deploy(name, ...args) {
  const c = await (await ethers.getContractFactory(name)).deploy(...args);
  await c.waitForDeployment();
  return c;
}

describe('Clanker complete Fusion system / mocked native trade, real Uniswap custody', function () {
  it('plans the creator-bound salt, launches collateralized supply, cycles inventory and settles native fees', async function () {
    const [owner, user, anotherCreator] = await ethers.getSigners();
    const manager = await new ethers.ContractFactory(managerArtifact.abi, managerArtifact.bytecode.object, owner).deploy(owner.address);
    await manager.waitForDeployment();
    const v3 = await new ethers.ContractFactory(v3FactoryArtifact.abi, v3FactoryArtifact.bytecode, owner).deploy();
    await v3.waitForDeployment();
    const quote = await deploy('ClankerQuoteMock');
    const escrow = await deploy('ClankerFeeEscrowMock', manager.target);
    const hook = await deploy('ClankerHookMock', manager.target, escrow.target);
    const buyer = await deploy('ClankerBuyAdapterMock', manager.target, hook.target);
    const native = await deploy('ClankerNativeFactoryMock', manager.target, hook.target, buyer.target, quote.target);
    await hook.wire(native.target, buyer.target);
    await escrow.setHook(hook.target);
    await buyer.setFactory(native.target);
    const adapter = await deploy('FusionClankerAdapter', native.target, buyer.target);
    const custody = await deploy('FusionInventory', manager.target);
    const executor = await deploy('V4Executor', manager.target, [hook.target]);
    const guard = await deploy('V3TwapGuard', v3.target, 3000);
    const cap = await native.launchSupply();
    const implementation = await deploy('FusionVault', quote.target, cap, adapter.target, executor.target, guard.target, custody.target);
    const factory = await deploy('FusionClankerFactory', implementation.target);

    // Permanent regression for the planner's local mining formula against OZ's
    // deployed deterministic clone prediction, including large salt values.
    for (const creator of [owner, user, anotherCreator]) {
      for (const n of [0n, 1n, 2n, 255n, 65535n, (1n << 128n) + 3n, ethers.MaxUint256]) {
        const salt = ethers.toBeHex(n, 32);
        expect(ethers.getAddress(predictVaultLocal(factory.target, implementation.target, creator.address, salt)))
          .to.equal(await factory.predictVault(creator.address, salt));
      }
    }
    await quote.mint(owner.address, 10_000n * Q);
    await quote.mint(user.address, 10_000n * Q);
    await quote.approve(factory.target, 2_000n * Q);
    const blockBeforePlan = await ethers.provider.getBlock('latest');
    const config = {
      creator: owner.address, name: 'Fusion Clanker', symbol: 'FC', metadataURI: 'ipfs://fixture',
      seedShares: 200_000n * W, minCreatorShares: 100_000n * W, quoteBudget: 1_000n * Q,
      deadline: BigInt(blockBeforePlan.timestamp) + 3600n, simulate: true,
      options: { buyTaxRate: 2_000_000n, sellTaxRate: 3_000_000n,
        dividendAllocationShare: 40_000_000n, minimumDividendHolding: W, metadataEditable: false },
      basket: { assets: [quote.target], amounts: [1_000n * Q], routes: [[]] },
      revenue: { denominator: 10000, accumulation: 4000, retirement: 2000, minStrategyQuote: 1 }
    };
    const manifest = { schemaVersion: 1, venue: 'clanker', chainId: 31337, settlementToken: quote.target,
      maxSupply: cap.toString(), contracts: { factory: factory.target, implementation: implementation.target,
        adapter: adapter.target, executor: executor.target } };
    const plan = await buildPlan({ provider: ethers.provider, config, manifest,
      artifactLoader: name => artifacts.readArtifact(name) });
    expect(plan.snapshot.number).to.equal(blockBeforePlan.number);
    expect(plan.blockers.map(b => b.code)).to.deep.equal(['NOT_BASE']);
    expect(plan.simulation.passed).to.equal(true);
    expect(plan.unsignedTransaction.to).to.equal(factory.target);
    expect(plan.prediction.token.toLowerCase()).to.match(/cccc$/);
    expect(await ethers.provider.getCode(plan.prediction.vault)).to.equal('0x');
    expect(await ethers.provider.getCode(plan.prediction.token)).to.equal('0x');
    expect(await native.isLaunchSaltUsed(plan.prediction.nativeScopedSalt)).to.equal(false); // eth_call persisted nothing.
    const copiedSaltVault = await factory.predictVault(anotherCreator.address, plan.launchConfig.salt);
    expect(scopedSalt(adapter.target, copiedSaltVault, plan.launchConfig.salt)).not.to.equal(plan.prediction.nativeScopedSalt);
    expect(await adapter.predictToken(copiedSaltVault, quote.target, plan.launchConfig)).not.to.equal(plan.prediction.token);

    await factory.createVaultInKind(plan.creation.basket, plan.launchConfig, plan.creation.revenue);
    const vault = await ethers.getContractAt('FusionVault', plan.prediction.vault);
    const token = await ethers.getContractAt('ClankerTokenMock', plan.prediction.token);
    const reserve = cap - config.seedShares;
    expect(await factory.vaultOf(token.target)).to.equal(vault.target);
    expect(await vault.funded()).to.equal(true);
    expect(await vault.outstandingSupply()).to.equal(config.seedShares);
    expect(await vault.collateralBalance(quote.target)).to.equal(1_000n * Q);
    expect(await token.balanceOf(owner.address)).to.equal(100_000n * W);
    expect(await token.balanceOf(hook.target)).to.equal(100_000n * W);
    expect(await token.balanceOf(vault.target)).to.equal(0);
    expect(await custody.balanceOf(token.target, vault.target)).to.equal(reserve);
    expect(await manager.balanceOf(custody.target, BigInt(token.target))).to.equal(reserve);
    expect(await token.balanceOf(manager.target)).to.equal(reserve);
    expect(await native.isLaunchSaltUsed(plan.prediction.nativeScopedSalt)).to.equal(true);
    const tracker = await ethers.getContractAt('ClankerDividendMock', await token.dividend());
    expect(await tracker.poolManager()).to.equal(manager.target);
    expect(await tracker.mandatoryExclusion(manager.target)).to.equal(true);

    await quote.mint(escrow.target, 100n * Q);
    await escrow.credit(vault.target, quote.target, 100n * Q);
    await expect(vault.previewDeposit(W)).to.be.revertedWithCustomError(vault, 'DispatchRequired');
    await vault.claimRevenue();
    expect(await vault.unclaimedRevenue()).to.equal(0);
    expect(await vault.creatorCredit()).to.equal(40n * Q);
    expect(await vault.accumulationCash()).to.equal(40n * Q);
    expect(await vault.retirementCash()).to.equal(20n * Q);
    await quote.connect(user).approve(vault.target, 53n * Q);
    await vault.connect(user).depositInKind(10_000n * W, [50n * Q], 3n * Q, config.deadline);
    expect(await token.balanceOf(user.address)).to.equal(10_000n * W);
    expect(await custody.balanceOf(token.target, vault.target)).to.equal(reserve - 10_000n * W);
    await token.connect(user).approve(vault.target, 10_000n * W);
    await vault.connect(user).redeemInKind(10_000n * W, [50n * Q], 53n * Q, config.deadline);
    expect(await vault.outstandingSupply()).to.equal(config.seedShares);
    expect(await custody.balanceOf(token.target, vault.target)).to.equal(reserve);
    expect(await manager.balanceOf(custody.target, BigInt(token.target))).to.equal(reserve);
    expect(await token.totalSupply()).to.equal(cap);
    expect(await quote.balanceOf(user.address)).to.equal(10_000n * Q);
    expect(await quote.allowance(factory.target, adapter.target)).to.equal(0);
    expect(await quote.allowance(adapter.target, buyer.target)).to.equal(0);
  });
});
