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

const fs=require('node:fs');
const path=require('node:path');
const coder=ethers.AbiCoder.defaultAbiCoder();
const NATIVE_CONFIG = 'tuple(uint256 poolShares,int24 expectedStartTick,uint256 curveId,uint24 buyFeePips,uint24 sellFeePips,uint16 holdersBps,uint16 autoLpBps,uint256 devBuyMinOut,bytes32 expectedTermsHash,address expectedToken,bytes32 operatorPayeesHash,tuple(bytes32 nonce,uint256 deadline,bytes signature) authorization,tuple(uint256 priceUsdE18,uint64 observedAt,uint64 expiresAt,bytes signature) priceAttestation)';

async function clankerFixture(){
    const [owner, user] = await ethers.getSigners();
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


    await native.setAcquired(cap - 750n * W);
    await native.setSpendBps(10000);
    const deadline=(await ethers.provider.getBlock('latest')).timestamp+10000;
    const config={creator:owner.address,name:'E1',symbol:'E1',metadataURI:'ipfs://fixture',
      seedShares:850n*W,minCreatorShares:100n*W,quoteBudget:10n*Q,deadline,
      simulate:false,options:{buyTaxRate:2000000n,sellTaxRate:3000000n,dividendAllocationShare:0n,minimumDividendHolding:0n,metadataEditable:false},
      basket:{assets:[quote.target],amounts:[800n*Q],routes:[[]]},
      revenue:{denominator:10000,accumulation:0,retirement:0,minStrategyQuote:0}};
    const manifest={schemaVersion:1,venue:'clanker',chainId:31337,settlementToken:quote.target,maxSupply:cap.toString(),contracts:{factory:factory.target,implementation:implementation.target,adapter:adapter.target,executor:executor.target}};
    const plan=await buildPlan({provider:ethers.provider,config,manifest,artifactLoader:n=>artifacts.readArtifact(n)});
    return {owner,user,quote,factory,cap,custody,config:plan.launchConfig,basket:config.basket,revenue:config.revenue,predicted:plan.prediction.vault};
}
async function bankrFixture(){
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
    const typed=false; let execution;
    if (typed) {
      const weth=await deploy('FusionTestToken','WETH',18);
      const router=await deploy('TypedTestV3Router',v3.target,weth.target);
      execution=await deploy('FusionExecutor',manager.target,[native.target],v3.target,router.target,weth.target);
    } else execution=await deploy('V4Executor',manager.target,[native.target]);
    const guard=await deploy('V3TwapGuard',v3.target,3000);
    const nonce=await ethers.provider.getTransactionCount(owner.address);
    const expectedFactory=ethers.getCreateAddress({from:owner.address,nonce:nonce+2});
    const adapter=await deploy('FusionBankrAdapter',expectedFactory,native.target,7);
    const cap=10000n*W, seed=850n*W, pool=751n*W;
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
      seedShares:seed,minCreatorShares:seed-pool+boughtShares,quoteBudget:typed ? 0n : 10n*Q,
      deadline:(await ethers.provider.getBlock('latest')).timestamp+3600,
      protocolData:coder.encode([NATIVE_CONFIG],[nativeConfig])};
    const basket={assets:[quote.target],amounts:[800n*Q],routes:[[]]};
    const revenue={denominator:10000,accumulation:0,retirement:0,minStrategyQuote:0};
    await native.configure(W,10000,false,false);
    return {owner,user,quote,factory,cap,custody,config,basket,revenue,predicted};
}

const rows=[];
describe('E1 shared native creation economics (mock price evidence only)',function(){
  this.timeout(180000);
  after(function(){
    if(process.env.E1_REPORT){fs.mkdirSync(path.dirname(process.env.E1_REPORT),{recursive:true});fs.writeFileSync(process.env.E1_REPORT,JSON.stringify({assumptions:'Native purchase output is configured, not a market price or affordability proof. Cash basket isolates launch accounting. Ownership failures remain release blockers.',rows},(_,v)=>typeof v==='bigint'?v.toString():v,2)+'\n');}
  });
  for(const [venue,fixture] of [['clanker',clankerFixture],['bankr',bankrFixture]]){
    it(`${venue}: cap/refund/rollback pass; full initial ownership remains FAIL`,async()=>{
      const f=await fixture();
      await f.quote.mint(f.owner.address,850n*Q);
      await f.quote.approve(f.factory.target,850n*Q);
      const before=await f.quote.balanceOf(f.owner.address);
      await expect(f.factory.createVaultWithQuote(f.basket,f.config,f.revenue,809n*Q)).reverted;
      expect(await f.quote.balanceOf(f.owner.address)).eq(before);
      expect(await ethers.provider.getCode(f.predicted)).eq('0x');
      expect(await f.factory.isVault(f.predicted)).eq(false);
      const receipt=await(await f.factory.createVaultWithQuote(f.basket,f.config,f.revenue,850n*Q)).wait();
      const vault=await ethers.getContractAt('FusionVault',f.predicted);
      const token=await ethers.getContractAt('IERC20',await vault.token());
      const outstanding=await vault.outstandingSupply(),creator=await token.balanceOf(f.owner.address);
      const spent=before-await f.quote.balanceOf(f.owner.address);
      expect(spent).eq(810n*Q);expect(spent).lte(850n*Q);
      expect(await vault.collateralBalance(f.quote.target)).eq(800n*Q);
      expect(await f.quote.balanceOf(f.factory.target)).eq(0);
      expect(await f.custody.balanceOf(token.target,vault.target)).eq(f.cap-outstanding);
      expect(creator).eq(100n*W);expect(outstanding).eq(850n*W);
      expect(await token.totalSupply()).eq(f.cap);
      expect(await f.factory.vaultOf(token.target)).eq(vault.target);
      rows.push({venue,cap:850n*Q,spent,refund:850n*Q-spent,backing:800n*Q,launchCharges:10n*Q,outstanding,creator,poolClaims:outstanding-creator,creatorBacking:800n*Q*creator/outstanding,gas:receipt.gasUsed,transactionHash:receipt.hash,capGate:'PASS',rollbackGate:'PASS',ownershipGate:creator===outstanding?'PASS':'FAIL'});
      if(process.env.E1_REQUIRE_FULL_OWNERSHIP==='1') expect(creator,'release gate: creator must own every redeemable share').eq(outstanding);
      else expect(creator,'documented legacy deficit must remain explicit').lt(outstanding);
    });
  }
});

const v4=pools=>({protocol:0,v4:pools,tokens:[],fees:[]});
async function indexFixture(){
  const [owner,user] = await ethers.getSigners();
  const manager=await new ethers.ContractFactory(managerArtifact.abi,managerArtifact.bytecode.object,owner).deploy(owner.address);
  await manager.waitForDeployment();
  const quote=await deploy('FusionTestToken','USDC',6),asset=await deploy('FusionTestToken','ASSET',18),weth=await deploy('FusionTestToken','WETH',18);
  const registry=await deploy('TypedTestV3Factory'),router=await deploy('TypedTestV3Router',registry.target,weth.target);
  for(const [a,b,fee] of [[quote,weth,500],[weth,asset,10000]]){
    const p=await deploy('TypedTestV3Pool',a.target,b.target,fee);await registry.setPool(a.target,b.target,fee,p.target);
  }
  const executor=await deploy('FusionExecutor',manager.target,[],registry.target,router.target,weth.target);
  const factory=await deploy('IndexFactory',quote.target,executor.target);
  for(const t of [quote,asset,weth]) for(const a of [owner.address,user.address,router.target]) await t.mint(a,10n**27n);
  await quote.approve(factory.target,ethers.MaxUint256);
  const deadline=(await ethers.provider.getBlock('latest')).timestamp+10000;
  const route={protocol:1,v4:[],tokens:[quote.target,weth.target,asset.target],fees:[500,10000]};
  const c={name:'E1 index control',symbol:'E1I',metadataURI:'ipfs://fixture',salt:ethers.id('e1-control'),assets:[quote.target],amounts:[800n*Q],routes:[v4([])],maxQuote:850n*Q,deadline};
  const predicted=await factory.predictVault(owner.address,c.salt);
  return {owner,quote,factory,c,predicted};
}
describe('E1 deposit index control',function(){
 it('same850 cap funds800 backing, refunds50 and creator owns100%; failed cap rolls back',async()=>{
  const f=await indexFixture(),before=await f.quote.balanceOf(f.owner.address);
  await expect(f.factory.createPortfolio({...f.c,maxQuote:799n*Q})).reverted;
  expect(await f.quote.balanceOf(f.owner.address)).eq(before);
  expect(await ethers.provider.getCode(f.predicted)).eq('0x');expect(await f.factory.isVault(f.predicted)).eq(false);
  await f.factory.createPortfolio(f.c);const v=await ethers.getContractAt('IndexVault',f.predicted);
  expect(before-await f.quote.balanceOf(f.owner.address)).eq(800n*Q);
  expect(await v.collateralBalance(f.quote.target)).eq(800n*Q);
  expect(await v.totalSupply()).eq(await v.balanceOf(f.owner.address));
 });
});
