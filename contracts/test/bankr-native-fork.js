const { expect } = require('chai');
const { ethers, artifacts } = require('hardhat');
const fs = require('node:fs');
const { plan } = require('../../scripts/contracts/plan-bankr.cts');
const abi = require('../../scripts/contracts/abi/bankr-native.json');
const pin = require('../config/base-fork.json');

const port = process.env.BANKR_TEST_FORK_PORT;
const Q = 1_000_000n;
const erc20 = [
  'function transfer(address,uint256) returns(bool)', 'function approve(address,uint256) returns(bool)',
  'function balanceOf(address) view returns(uint256)', 'function allowance(address,address) view returns(uint256)'
];

(port ? describe : describe.skip)('Bankr native lifecycle on a disposable Base fork', function () {
  this.timeout(240000);
  let provider, snapshot;
  after(async () => {
    try {
      if (snapshot) expect(await provider.send('evm_revert', [snapshot])).eq(true);
    } finally { provider?.destroy(); }
  });

  it('launches with USDC, verifies reserve custody and buys the new shares via the native pool', async function () {
    expect(port).to.match(/^\d{1,5}$/);
    const manifest = JSON.parse(fs.readFileSync(process.env.BANKR_TEST_MANIFEST, 'utf8'));
    expect(manifest.venue).eq('bankr');
    expect(manifest.executionVersion).eq(2);
    provider = new ethers.JsonRpcProvider('http://127.0.0.1:' + port, undefined, { cacheTimeout: -1, pollingInterval: 100 });
    expect((await provider.getNetwork()).chainId).eq(31337n);
    await provider.send('anvil_nodeInfo', []);
    expect((await provider.getBlock(pin.blockNumber)).hash).eq(pin.blockHash);
    const receipt = manifest.receipts.find(item => item.contract === 'FusionBankrFactory');
    expect((await provider.getBlock(receipt.blockNumber)).hash).eq(receipt.blockHash);
    snapshot = await provider.send('evm_snapshot', []);
    await provider.send('anvil_setBlockTimestampInterval', [1]);
    const creator = await provider.getSigner(2);
    const buyer = await provider.getSigner(3);
    const usdc = new ethers.Contract(pin.settlementToken, erc20, creator);
    const donor = '0xd0b53D9277642d899DF5C87A3966A349A798F224';
    await provider.send('anvil_impersonateAccount', [donor]);
    try {
      await provider.send('anvil_setBalance', [donor, ethers.toQuantity(ethers.parseEther('1'))]);
      const funded = usdc.connect(new ethers.JsonRpcSigner(provider, donor));
      await (await funded.transfer(creator.address, 200n * Q)).wait();
      await (await funded.transfer(buyer.address, 100n * Q)).wait();
    } finally { await provider.send('anvil_stopImpersonatingAccount', [donor]); }
    const factory = new ethers.Contract(manifest.contracts.factory, (await artifacts.readArtifact('FusionBankrFactory')).abi, creator);
    const cap = await factory.maxSupply();
    const settings = new ethers.Contract(manifest.native.settings, abi.settings, provider);
    const [low, high] = await settings.startTickBounds(manifest.launchpadId, usdc.target, cap, [0, 0, 0, '0x']);
    const startTick = Math.round(Number((low + high) / 2n) / 200) * 200;
    const seed = cap * 9n / 10n, poolShares = cap * 8n / 10n;
    const salt = ethers.id('bankr-fork-' + await creator.getNonce());
    const result = await plan({
      factory: factory.target, creator: creator.address,
      launch: { name: 'Fork basket', symbol: 'BASK', metadataURI: 'ipfs://fork-acceptance', salt,
        seedShares: String(seed), minCreatorShares: String(seed - poolShares), quoteBudget: '0' },
      bankr: { poolShares: String(poolShares), expectedStartTick: startTick }
    }, provider);
    expect(result.blockers, JSON.stringify(result.blockers, (_, v) => typeof v === 'bigint' ? String(v) : v)).deep.eq([]);
    const config = result.fusionConfig, token = result.resolved.predictedToken;
    const backing = 100n * Q, maximum = 105n * Q;
    const basket = { assets: [usdc.target], amounts: [backing], routes: [{protocol:0,v4:[],tokens:[],fees:[]}] };
    const revenue = { denominator:10000,accumulation:0,retirement:0,minStrategyQuote:0 };
    await (await usdc.approve(factory.target, maximum)).wait();
    const before = await usdc.balanceOf(creator.address);
    expect(await factory.createVaultWithRoutes.staticCall(basket, config, revenue, maximum)).eq(result.addresses.vault);
    const created = await (await factory.createVaultWithRoutes(basket, config, revenue, maximum)).wait();
    expect(await factory.vaultOf(token)).eq(result.addresses.vault);
    const vault = new ethers.Contract(result.addresses.vault, (await artifacts.readArtifact('FusionVault')).abi, provider);
    expect(before - await usdc.balanceOf(creator.address)).eq(backing);
    expect(await usdc.balanceOf(vault.target)).eq(backing);
    expect(await vault.outstandingSupply()).eq(seed);
    const inventory = new ethers.Contract(manifest.contracts.inventory, (await artifacts.readArtifact('FusionInventory')).abi, provider);
    expect(await inventory.balanceOf(token, vault.target)).eq(cap - seed);
    const share = new ethers.Contract(token, erc20, provider);
    expect(await share.balanceOf(creator.address)).eq(seed - poolShares);
    const key = (await vault.pool()).toObject();
    const route = { token, paired: usdc.target, bridgeFee:0, legacyFee:0, legacy:false, key };
    const router = new ethers.Contract(manifest.quickBuyRouter, (await artifacts.readArtifact('FusionQuickBuyRouter')).abi, buyer);
    const spend = 10n * Q, minimum = await router.quote.staticCall(route, spend) * 995n / 1000n;
    expect(minimum).gt(0n);
    await (await usdc.connect(buyer).approve(router.target, spend)).wait();
    const cashBefore = await usdc.balanceOf(buyer.address), sharesBefore = await share.balanceOf(buyer.address);
    const bought = await (await router.buy(route, spend, minimum, config.deadline)).wait();
    const fill = bought.logs.filter(log => log.address === router.target).map(log => router.interface.parseLog(log))
      .filter(event => event?.name === 'QuickBuy');
    expect(fill).length(1);
    expect(fill[0].args.buyer).eq(buyer.address);
    expect(fill[0].args.token).eq(token);
    expect(fill[0].args.amountIn).eq(spend);
    const received = await share.balanceOf(buyer.address) - sharesBefore;
    expect(received).eq(fill[0].args.received).and.gte(minimum);
    expect(cashBefore - await usdc.balanceOf(buyer.address)).eq(spend);
    expect(await usdc.allowance(buyer.address, router.target)).eq(0n);
    console.log(JSON.stringify({ vault:vault.target, token, launch:created.hash, launchBlock:created.blockHash,
      buy:bought.hash, buyBlock:bought.blockHash, spent:String(spend), minimum:String(minimum), received:String(received) }));
  });
});
