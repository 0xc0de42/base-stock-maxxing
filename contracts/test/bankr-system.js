const {expect} = require('chai');
const {ethers} = require('hardhat');
const managerArtifact = require('@uniswap/v4-core/out/PoolManager.sol/PoolManager.json');
const v3FactoryArtifact = require('./fixtures/UniswapV3Factory.json');
const W=10n**18n, Q=10n**6n;
const coder = ethers.AbiCoder.defaultAbiCoder();
const NATIVE_CONFIG = 'tuple(uint256 poolShares,int24 expectedStartTick,uint256 curveId,uint24 buyFeePips,uint24 sellFeePips,uint16 holdersBps,uint16 autoLpBps,uint256 devBuyMinOut,bytes32 expectedTermsHash,address expectedToken,bytes32 operatorPayeesHash,tuple(bytes32 nonce,uint256 deadline,bytes signature) authorization,tuple(uint256 priceUsdE18,uint64 observedAt,uint64 expiresAt,bytes signature) priceAttestation)';
async function deploy(name,...args) {const c=await (await ethers.getContractFactory(name)).deploy(...args); await c.waitForDeployment(); return c;}

describe('Bankr complete Fusion system / mocked native launch, real Uniswap custody', function () {
  for (const typed of [false, true]) it(typed ? 'creates through typed USDC funding with no native buy, then issues and redeems' : 'creates in kind with a native buy, then issues and redeems', async function () {
    const [owner,user]=await ethers.getSigners();
    const manager=await new ethers.ContractFactory(managerArtifact.abi,managerArtifact.bytecode.object,owner).deploy(owner.address);
    await manager.waitForDeployment();
    const v3=await new ethers.ContractFactory(v3FactoryArtifact.abi,v3FactoryArtifact.bytecode,owner).deploy();
    await v3.waitForDeployment();
    const quote=await deploy('FusionTestToken','USDC',6);
    const ledger=await deploy('BankrMockLedger');
    const native=await deploy('BankrMockNativeFactory',ledger.target);
    await native.setPoolManager(manager.target);
    const custody=await deploy('FusionInventory',manager.target);
    let execution;
    if (typed) {
      const weth=await deploy('FusionTestToken','WETH',18);
      const router=await deploy('TypedTestV3Router',v3.target,weth.target);
      execution=await deploy('FusionExecutor',manager.target,[native.target],v3.target,router.target,weth.target);
    } else execution=await deploy('V4Executor',manager.target,[native.target]);
    const guard=await deploy('V3TwapGuard',v3.target,3000);
    const nonce=await ethers.provider.getTransactionCount(owner.address);
    const expectedFactory=ethers.getCreateAddress({from:owner.address,nonce:nonce+2});
    const adapter=await deploy('FusionBankrAdapter',expectedFactory,native.target,7);
    const cap=10000n*W, seed=1000n*W, pool=100n*W;
    const implementation=await deploy('FusionVault',quote.target,cap,adapter.target,execution.target,guard.target,custody.target);
    const factory=await deploy('FusionBankrFactory',implementation.target);
    expect(factory.target).eq(expectedFactory);
    expect(await adapter.fusionFactory()).eq(factory.target);
    const salt=ethers.id('bankr whole system');
    const predicted=await factory.predictVault(owner.address,salt);
    const tokenAddress=await native.predict(ethers.keccak256(coder.encode(['address','bytes32'],[predicted,salt])));
    const boughtShares=typed ? 0n : W;
    const nativeConfig={poolShares:pool,expectedStartTick:-80000,curveId:0,buyFeePips:10000,sellFeePips:10000,
      holdersBps:2000,autoLpBps:1000,devBuyMinOut:boughtShares,expectedTermsHash:ethers.id('mock resolved terms'),
      expectedToken:tokenAddress,operatorPayeesHash:ethers.id('mock empty payees'),
      authorization:{nonce:ethers.ZeroHash,deadline:0,signature:'0x'},
      priceAttestation:{priceUsdE18:0,observedAt:0,expiresAt:0,signature:'0x'}};
    const config={name:'Fusion Bankr',symbol:'FB',metadataURI:'ipfs://fixture',salt,maxSupply:cap,
      seedShares:seed,minCreatorShares:seed-pool+boughtShares,quoteBudget:typed ? 0n : 20n*Q,
      deadline:(await ethers.provider.getBlock('latest')).timestamp+3600,
      protocolData:coder.encode([NATIVE_CONFIG],[nativeConfig])};
    const basket={assets:[quote.target],amounts:[1000n*Q],routes:[[]]};
    const revenue={denominator:10000,accumulation:4000,retirement:2000,minStrategyQuote:1};
    await native.configure(W,10000,false,false);
    await quote.mint(owner.address,10000n*Q); await quote.mint(user.address,10000n*Q);
    await quote.approve(factory.target,ethers.MaxUint256);
    if (typed) {
      const routes=[{protocol:0,v4:[],tokens:[],fees:[]}];
      const before=await quote.balanceOf(owner.address);
      await factory.createVaultWithRoutes({...basket,routes},config,revenue,1100n*Q);
      expect(before-await quote.balanceOf(owner.address)).eq(1000n*Q);
      expect(await quote.balanceOf(factory.target)).eq(0n);
    } else await factory.createVaultInKind(basket,config,revenue);
    const vault=await ethers.getContractAt('FusionVault',predicted);
    const token=await ethers.getContractAt('BankrMockToken',tokenAddress);
    expect(await vault.outstandingSupply()).eq(seed);
    expect(await vault.collateralBalance(quote.target)).eq(1000n*Q);
    expect(await token.balanceOf(owner.address)).eq(seed-pool+boughtShares);
    expect(await custody.balanceOf(tokenAddress,predicted)).eq(cap-seed);
    expect(await manager.balanceOf(custody.target,BigInt(tokenAddress))).eq(cap-seed);
    expect(await token.balanceOf(await native.escrowOf(tokenAddress))).eq(0);
    const distributor=await ethers.getContractAt('BankrMockDistributor',await native.distributorOf(tokenAddress));
    expect(await distributor.rewardExcluded(predicted)).eq(true);
    expect(await ledger.claimRestricted(predicted)).eq(true);
    expect(await ledger.isClaimOperator(predicted,adapter.target)).eq(true);
    const [poolId]=await native.poolOf(tokenAddress);
    const creatorBucket=ethers.solidityPackedKeccak256(['bytes32','string'],[poolId,'creator']);
    await quote.mint(ledger.target,100n*Q); await ledger.credit(creatorBucket,predicted,100n*Q);
    await expect(vault.previewDeposit(W)).to.be.revertedWithCustomError(vault,'DispatchRequired');
    await vault.claimRevenue();
    expect(await vault.unclaimedRevenue()).eq(0);
    expect(await vault.creatorCredit()).eq(40n*Q);
    expect(await vault.accumulationCash()).eq(40n*Q);
    expect(await vault.retirementCash()).eq(20n*Q);
    await quote.connect(user).approve(predicted,106n*Q);
    await vault.connect(user).depositInKind(100n*W,[100n*Q],6n*Q,config.deadline);
    expect(await token.balanceOf(user.address)).eq(100n*W);
    await token.connect(user).approve(predicted,100n*W);
    await vault.connect(user).redeemInKind(100n*W,[100n*Q],106n*Q,config.deadline);
    expect(await vault.outstandingSupply()).eq(seed);
    expect(await custody.balanceOf(tokenAddress,predicted)).eq(cap-seed);
    expect(await token.totalSupply()).eq(cap);
    expect(await quote.balanceOf(user.address)).eq(10000n*Q);
    expect(await quote.allowance(factory.target,adapter.target)).eq(0);
    expect(await quote.allowance(adapter.target,native.target)).eq(0);
    await expect(deploy('FusionBankrFactory',implementation.target)).to.be.reverted;
  });
});
