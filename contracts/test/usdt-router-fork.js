// Opt-in. Start a fresh disposable Anvil Base fork at block 68001374, then run
// USDT_TEST_FORK_PORT=<port> npx hardhat test test/usdt-router-fork.js
const { expect } = require('chai');
const { ethers, artifacts } = require('hardhat');
const { buildPlan } = require('../../scripts/contracts/plan-clanker.cjs');
const fork = require('../config/base-fork.json');

const port = process.env.USDT_TEST_FORK_PORT;
const USDT = '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2';
const Q = 1_000_000n;
const TOKEN = [
  'function balanceOf(address) view returns(uint256)', 'function approve(address,uint256) returns(bool)',
  'function allowance(address,address) view returns(uint256)', 'function transfer(address,uint256) returns(bool)'
];

(port ? describe : describe.skip)('USDT conversion on a disposable pinned Base fork', function () {
  this.timeout(600000);
  let provider;
  after(() => provider?.destroy());

  it('mints and redeems through native Clanker and the deployed stablecoin pool', async function () {
    expect(port).to.match(/^\d{1,5}$/);
    provider = new ethers.JsonRpcProvider('http://127.0.0.1:' + port, undefined, { cacheTimeout: -1, pollingInterval: 80 });
    const info = await provider.send('anvil_nodeInfo', []);
    expect((await provider.getNetwork()).chainId).eq(31337n);
    expect(Number(info.forkConfig.forkBlockNumber)).eq(fork.blockNumber);
    expect((await provider.getBlock('latest')).hash).eq(fork.blockHash);
    const owner = await provider.getSigner(0);
    const user = await provider.getSigner(1);
    const usdc = new ethers.Contract(fork.settlementToken, TOKEN, owner);
    const usdt = new ethers.Contract(USDT, TOKEN, user);
    async function deploy(name, ...args) {
      const a = await artifacts.readArtifact(name);
      const c = await new ethers.ContractFactory(a.abi, a.bytecode, owner).deploy(...args);
      return c.waitForDeployment();
    }
    async function fund(token, donor, recipient, amount) {
      await provider.send('anvil_impersonateAccount', [donor]);
      try {
        await provider.send('anvil_setBalance', [donor, ethers.toQuantity(10n ** 18n)]);
        const signer = new ethers.JsonRpcSigner(provider, donor);
        await (await token.connect(signer).transfer(recipient, amount)).wait();
      } finally {
        await provider.send('anvil_stopImpersonatingAccount', [donor]);
      }
    }

    // Transfer existing balances from separate WETH pools on this disposable fork.
    await fund(usdc, '0xd0b53D9277642d899DF5C87A3966A349A798F224', owner.address, 11000n * Q);
    await fund(usdt, '0xd92E0767473D1E3FF11Ac036f2b1DB90aD0aE55F', user.address, 10n * Q);
    const native = new ethers.Contract(fork.native.factory, ['function launchSupply() view returns(uint256)'], provider);
    const cap = await native.launchSupply();
    const seed = cap - cap / 10000n;
    const shares = cap / 50000n;
    const manager = fork.native.poolManager;
    const inventory = await deploy('FusionInventory', manager);
    const execution = await deploy('V4Executor', manager, [fork.native.hook]);
    const guard = await deploy('V3TwapGuard', fork.referenceFactory, fork.referenceFee);
    const adapter = await deploy('FusionClankerAdapter', fork.native.factory, fork.native.buyAdapter);
    const implementation = await deploy('FusionVault', usdc.target, cap, adapter.target, execution.target, guard.target, inventory.target);
    const factory = await deploy('FusionClankerFactory', implementation.target);
    const router = (await deploy('FusionUsdtRouter', factory.target)).connect(user);
    const backing = 10000n * Q;
    await (await usdc.approve(factory.target, 11000n * Q)).wait();
    const plan = await buildPlan({ provider, artifactLoader: name => artifacts.readArtifact(name), config: {
      factory: factory.target, creator: owner.address, name: 'USDT fork test', symbol: 'UFORK',
      seedShares: seed, minCreatorShares: 1n, quoteBudget: 1000n * Q, options: { buyTaxRate: 2000000n, sellTaxRate: 2000000n },
      basket: { assets: [usdc.target], amounts: [backing], routes: [[]] },
      revenue: { denominator: 10000, accumulation: 0, retirement: 0, minStrategyQuote: 0 }, simulate: true
    } });
    expect(plan.blockers.map(b => b.code)).deep.equal(['NOT_BASE']);
    await (await owner.sendTransaction(plan.unsignedTransaction)).wait();
    const vault = new ethers.Contract(plan.prediction.vault, (await artifacts.readArtifact('FusionVault')).abi, provider);
    const share = new ethers.Contract(plan.prediction.token, TOKEN, user);
    const deadline = (await provider.getBlock('latest')).timestamp + 1000;
    const budget = Q;
    const maximum = 2n * Q;
    // Preserve pre-existing dust across both conversions.
    await (await usdt.transfer(router.target, 7)).wait();
    await (await usdt.approve(router.target, maximum)).wait();
    const before = await usdt.balanceOf(user.address);
    await expect(router.depositUsdt.staticCall(owner.address, shares, budget, maximum, deadline)).to.be.reverted;
    await expect(router.depositUsdt.staticCall(vault.target, shares, budget, maximum, 1)).to.be.reverted;
    await expect(router.depositUsdt.staticCall(vault.target, shares, budget, 1, deadline)).to.be.reverted;
    await expect(router.depositUsdt.staticCall(vault.target, shares, 1, maximum, deadline)).to.be.reverted;
    const expectedCost = await router.depositUsdt.staticCall(vault.target, shares, budget, maximum, deadline);
    const [added] = await vault.previewDeposit(shares);
    const mint = await (await router.depositUsdt(vault.target, shares, budget, maximum, deadline)).wait();
    const afterMint = await usdt.balanceOf(user.address);
    expect(before - afterMint).eq(expectedCost);
    expect(expectedCost).gt(0n).and.lt(budget);
    expect(await share.balanceOf(user.address)).eq(shares);
    expect(await vault.outstandingSupply()).eq(seed + shares);
    expect(await vault.collateralBalance(usdc.target)).eq(backing + added);
    expect(await usdc.allowance(router.target, vault.target)).eq(0);

    await (await share.approve(router.target, shares)).wait();
    const received = await router.redeemUsdt.staticCall(vault.target, shares, 1, deadline);
    await expect(router.redeemUsdt.staticCall(vault.target, shares, received + 1n, deadline)).to.be.reverted;
    const [removed] = await vault.previewRedeem(shares);
    const redeem = await (await router.redeemUsdt(vault.target, shares, received, deadline)).wait();
    expect(await usdt.balanceOf(user.address) - afterMint).eq(received);
    expect(await share.balanceOf(user.address)).eq(0);
    expect(await vault.outstandingSupply()).eq(seed);
    expect(await vault.collateralBalance(usdc.target)).eq(backing + added - removed);
    expect(await usdt.balanceOf(router.target)).eq(7);
    expect(await usdc.balanceOf(router.target)).eq(0);
    expect(await share.balanceOf(router.target)).eq(0);
    const swapRouter = await router.SWAP_ROUTER();
    expect(await usdt.allowance(router.target, swapRouter)).eq(0);
    expect(await usdc.allowance(router.target, swapRouter)).eq(0);
    expect(await share.allowance(router.target, vault.target)).eq(0);
    for (const receipt of [mint, redeem]) {
      expect(receipt.logs.some(log => log.address === '0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1'
        && log.topics[0] === ethers.id('Swap(address,address,int256,int256,uint160,uint128,int24)'))).eq(true);
    }
    console.log(`Fork mint ${mint.hash} spent ${expectedCost} raw USDT. Redeem ${redeem.hash} paid ${received} raw USDT.`);
  });
});
