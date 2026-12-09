const {expect}=require('chai');
const {ethers,network}=require('hardhat');
const managerArtifact=require('@uniswap/v4-core/out/PoolManager.sol/PoolManager.json');
const W=10n**18n,Q=10n**6n,PRICE=10n**24n;
const CAP=10000n*W,SEED=1000n*W,POOL=100n*W;
const coder=ethers.AbiCoder.defaultAbiCoder();
function key(a,b){const [x,y]=[a,b].sort((u,v)=>BigInt(u)<BigInt(v)?-1:1);return{currency0:x,currency1:y,fee:3000,tickSpacing:60,hooks:ethers.ZeroAddress};}
async function deploy(name,...args){const x=await(await ethers.getContractFactory(name)).deploy(...args);await x.waitForDeployment();return x;}
async function fixture({quoteInBasket=true,revenue={denominator:10000,accumulation:4000,retirement:2000,minStrategyQuote:1n}}={}){
 const [owner,user,attacker]=await ethers.getSigners();
 const manager=await new ethers.ContractFactory(managerArtifact.abi,managerArtifact.bytecode.object,owner).deploy(owner.address);await manager.waitForDeployment();
 const quote=await deploy('FusionTestToken','USDC',6), asset=await deploy('FusionTestToken','ASSET',18);
 const execution=await deploy('FusionTestExecution',manager.target),guard=await deploy('FusionTestGuard');
 const custody=await deploy('FusionInventory',manager.target);
 const adapter=await deploy('FusionTestLaunchAdapter',manager.target,execution.target);
 const impl=await deploy('FusionVault',quote.target,CAP,adapter.target,execution.target,guard.target,custody.target);
 const factory=await deploy('FusionFactory',impl.target);
 await quote.mint(owner.address,1000000n*Q);await quote.mint(user.address,1000000n*Q);
 await quote.mint(execution.target,1000000n*Q);await quote.mint(adapter.target,1000000n*Q);
 await asset.mint(owner.address,1000000n*W);await asset.mint(user.address,1000000n*W);await asset.mint(execution.target,1000000n*W);
 await execution.setPrice(asset.target,PRICE);await guard.set(asset.target,PRICE*102n/100n);
 const assets=(quoteInBasket?[quote.target,asset.target]:[asset.target]).sort((a,b)=>BigInt(a)<BigInt(b)?-1:1);
 const basket={assets,amounts:assets.map(a=>a===quote.target?200n*Q:100n*W),routes:assets.map(a=>a===quote.target?[]:[key(quote.target,a)])};
 const now=(await ethers.provider.getBlock('latest')).timestamp;
 const config={name:'FusionTest',symbol:'FUS',metadataURI:'ipfs://fixture',salt:ethers.id('unique creator salt'),maxSupply:CAP,seedShares:SEED,minCreatorShares:SEED-POOL,quoteBudget:10n*Q,deadline:now+86400,protocolData:coder.encode(['uint256'],[POOL])};
 for(const t of [quote,asset])await t.approve(factory.target,ethers.MaxUint256);
 const vaultAddress=await factory.predictVault(owner.address,config.salt);
 await factory.createVaultInKind(basket,config,revenue);
 const vault=await ethers.getContractAt('FusionVault',vaultAddress),share=await ethers.getContractAt('FusionTestToken',await vault.token());
 await execution.setPrice(share.target,PRICE);await guard.set(share.target,PRICE*102n/100n);
 return {owner,user,attacker,manager,quote,asset,execution,guard,custody,adapter,impl,factory,basket,config,revenue,vault,share};
}
async function approveDepositor(f,who){for(const t of [f.quote,f.asset])await t.connect(who).approve(f.vault.target,ethers.MaxUint256);}
async function assertBacking(f){
 const s=await f.vault.outstandingSupply();expect(await f.share.totalSupply()).eq(CAP);
 expect(await f.custody.balanceOf(f.share.target,f.vault.target)).eq(CAP-s);
 expect(await f.manager.balanceOf(f.custody.target,BigInt(f.share.target))).gte(CAP-s);
 for(const a of f.basket.assets){const t=await ethers.getContractAt('FusionTestToken',a);expect(await t.balanceOf(f.vault.target)).gte(await f.vault.collateralBalance(a));}
 const reserve=await f.vault.collateralBalance(f.quote.target)+await f.vault.creatorCredit()+await f.vault.accumulationCash()+await f.vault.retirementCash();
 expect(await f.quote.balanceOf(f.vault.target)).gte(reserve);
}
describe('Fusion accounting / both native adapters share these invariants',function(){
 it('backs pool and creator shares, stores exact reserve as real PoolManager claims, locks implementations',async()=>{
  const f=await fixture();expect(await f.vault.outstandingSupply()).eq(SEED);expect(await f.share.balanceOf(f.owner.address)).eq(SEED-POOL);
  expect(await f.factory.vaultOf(f.share.target)).eq(f.vault.target);expect(await f.factory.isVault(f.vault.target)).eq(true);
  expect(await f.share.balanceOf(f.manager.target)).eq(CAP-SEED);expect(await f.share.balanceOf(f.vault.target)).eq(0);
  await expect(f.impl.initialize(f.owner.address,f.basket.assets,f.revenue,f.basket.routes)).to.be.reverted;
  await expect(f.vault.initialize(f.owner.address,f.basket.assets,f.revenue,f.basket.routes)).to.be.reverted;
  await assertBacking(f);
 });
 it('issues in-kind with upward rounding and includes delivered strategy cash',async()=>{
  const f=await fixture();await f.quote.transfer(f.vault.target,100n*Q);await approveDepositor(f,f.user);
  const amounts=await f.vault.previewDeposit(100n*W);const [a,r]=await f.vault.previewStrategyCash(100n*W,true);
  expect(a).eq(4n*Q);expect(r).eq(2n*Q);
  await f.vault.connect(f.user).depositInKind(100n*W,[...amounts],a+r,f.config.deadline);
  expect(await f.share.balanceOf(f.user.address)).eq(100n*W);expect(await f.vault.creatorCredit()).eq(40n*Q);
  expect(await f.vault.accumulationCash()).eq(44n*Q);expect(await f.vault.retirementCash()).eq(22n*Q);await assertBacking(f);
 });
 it('rejects understated contributions and strategy caps without consuming funds',async()=>{
  const f=await fixture();await f.quote.transfer(f.vault.target,100n*Q);await approveDepositor(f,f.user);
  const amounts=[...await f.vault.previewDeposit(W)];const cash=await f.quote.balanceOf(f.user.address);amounts[0]-=1n;
  await expect(f.vault.connect(f.user).depositInKind(W,amounts,Q,f.config.deadline)).to.be.reverted;
  await expect(f.vault.connect(f.user).depositInKind(W,[...await f.vault.previewDeposit(W)],0,f.config.deadline)).to.be.reverted;
  expect(await f.quote.balanceOf(f.user.address)).eq(cash);expect(await f.vault.outstandingSupply()).eq(SEED);await assertBacking(f);
 });
 it('blocks dilutive issuance on unclaimed fees but permits in-kind redemption during a claim outage',async()=>{
  const f=await fixture();await f.adapter.setOwed(f.vault.target,100n*Q);await f.adapter.setClaimsFail(true);
  await expect(f.vault.previewDeposit(W)).to.be.revertedWithCustomError(f.vault,'DispatchRequired');
  await f.share.approve(f.vault.target,W);await f.vault.redeemInKind(W,f.basket.assets.map(()=>0),0,f.config.deadline);
  expect(await f.vault.outstandingSupply()).eq(SEED-W);await assertBacking(f);
  await f.adapter.setClaimsFail(false);await f.vault.claimRevenue();expect(await f.vault.unclaimedRevenue()).eq(0);
  expect(await f.vault.accumulationCash()).eq(40n*Q);
 });
 it('redeems proportional collateral and shareholder cash while retaining creator credit',async()=>{
  const f=await fixture();await f.quote.transfer(f.vault.target,100n*Q);await f.vault.syncRevenue();
  const before=await f.quote.balanceOf(f.owner.address);await f.share.approve(f.vault.target,100n*W);
  await f.vault.redeemInKind(100n*W,f.basket.assets.map(()=>0),26n*Q,f.config.deadline);
  expect(await f.quote.balanceOf(f.owner.address)-before).eq(26n*Q);expect(await f.vault.creatorCredit()).eq(40n*Q);
  expect(await f.vault.accumulationCash()).eq(36n*Q);expect(await f.vault.retirementCash()).eq(18n*Q);await assertBacking(f);
 });
 it('performs quote issuance atomically and refunds unused budget with no residual approvals',async()=>{
  const f=await fixture();await f.quote.connect(f.user).approve(f.vault.target,100n*Q);
  const before=await f.quote.balanceOf(f.user.address);await f.vault.connect(f.user).depositQuote(100n*W,100n*Q,f.config.deadline);
  expect(before-await f.quote.balanceOf(f.user.address)).eq(30n*Q);expect(await f.share.balanceOf(f.user.address)).eq(100n*W);
  expect(await f.quote.allowance(f.vault.target,f.execution.target)).eq(0);await assertBacking(f);
 });
 it('quote redemption sells each asset and enforces the aggregate minimum atomically',async()=>{
  const f=await fixture();await f.share.approve(f.vault.target,100n*W);
  const before=await f.quote.balanceOf(f.owner.address);
  await expect(f.vault.redeemQuote(100n*W,31n*Q,f.config.deadline)).to.be.reverted;
  expect(await f.vault.outstandingSupply()).eq(SEED);
  await f.vault.redeemQuote(100n*W,30n*Q,f.config.deadline);
  expect(await f.quote.balanceOf(f.owner.address)-before).eq(30n*Q);
  expect(await f.asset.allowance(f.vault.target,f.execution.target)).eq(0);await assertBacking(f);
 });
 it('a failed swap rolls back share retirement, inventory, collateral and user transfers',async()=>{
  const f=await fixture();await f.share.approve(f.vault.target,W);await f.execution.setFail(true);
  const oldShares=await f.share.balanceOf(f.owner.address),oldCollateral=await f.vault.collateralBalance(f.asset.target);
  await expect(f.vault.redeemQuote(W,1,f.config.deadline)).to.be.revertedWith('execution');
  expect(await f.share.balanceOf(f.owner.address)).eq(oldShares);expect(await f.vault.collateralBalance(f.asset.target)).eq(oldCollateral);
  expect(await f.vault.outstandingSupply()).eq(SEED);await assertBacking(f);
 });
 it('rejects fee-on-transfer collateral and expired requests',async()=>{
  const f=await fixture();await approveDepositor(f,f.user);await f.asset.setTax(true);
  await expect(f.vault.connect(f.user).depositInKind(W,f.basket.assets.map(()=>ethers.MaxUint256),Q,f.config.deadline)).to.be.reverted;
  await f.asset.setTax(false);await expect(f.vault.connect(f.user).depositQuote(W,Q,1)).to.be.reverted;
  await assertBacking(f);
 });
 it('pays creator credits only to the creator even if a third party triggers forwarding',async()=>{
  const f=await fixture();await f.quote.transfer(f.vault.target,100n*Q);
  const before=await f.quote.balanceOf(f.owner.address);await f.vault.connect(f.attacker).forwardTaxRevenue();
  expect(await f.quote.balanceOf(f.owner.address)-before).eq(40n*Q);expect(await f.vault.creatorCredit()).eq(0);
  await expect(f.custody.connect(f.attacker).withdraw(f.share.target,1,f.attacker.address)).to.be.reverted;
  await expect(f.custody.unlockCallback('0x')).to.be.reverted;await assertBacking(f);
 });
 it('accumulates in basket proportions, bounded by budget/oracle and cooldown',async()=>{
  const f=await fixture();await f.quote.transfer(f.vault.target,100n*Q);
  await f.vault.executeAccumulation(W/10n);
  expect(await f.vault.collateralBalance(f.asset.target)).eq(110n*W);
  expect(await f.vault.collateralBalance(f.quote.target)).eq(220n*Q);
  expect(await f.vault.accumulationCash()).eq(10n*Q);expect(await f.vault.outstandingSupply()).eq(SEED);
  await expect(f.vault.executeAccumulation(W/100n)).to.be.reverted;await assertBacking(f);
 });
 it('retirement preserves total supply, adds reserve shares and keeps collateral with remaining holders',async()=>{
  const f=await fixture();await f.quote.transfer(f.vault.target,100n*Q);await f.vault.executeRetirement(10n*Q);
  expect(await f.vault.outstandingSupply()).eq(SEED-10n*W);expect(await f.share.totalSupply()).eq(CAP);
  expect(await f.vault.collateralBalance(f.asset.target)).eq(100n*W);expect(await f.vault.retirementCash()).eq(10n*Q);
  await expect(f.vault.executeRetirement(Q)).to.be.reverted;await assertBacking(f);
 });
 it('fails treasury closed without a mature reference while keeping in-kind paths live',async()=>{
  const f=await fixture();await f.quote.transfer(f.vault.target,100n*Q);await f.guard.set(f.share.target,0);
  await expect(f.vault.executeRetirement(Q)).to.be.revertedWith('NoMatureReference');
  await f.share.approve(f.vault.target,W);await f.vault.redeemInKind(W,f.basket.assets.map(()=>0),0,f.config.deadline);await assertBacking(f);
 });
 it('preserves fractional revenue split remainders across one-unit arrivals',async()=>{
  const f=await fixture({revenue:{denominator:7,accumulation:2,retirement:3,minStrategyQuote:1}});
  for(let i=0;i<35;i++){await f.quote.transfer(f.vault.target,1);await f.vault.syncRevenue();}
  expect(await f.vault.creatorCredit()).eq(10);expect(await f.vault.accumulationCash()).eq(10);expect(await f.vault.retirementCash()).eq(15);await assertBacking(f);
 });
 it('supports direct nested Fusion constituents without granting authority over the nested vault',async()=>{
  const f=await fixture();const salt=ethers.id('nested');const b={assets:[f.share.target],amounts:[10n*W],routes:[[]]};
  await f.share.approve(f.factory.target,10n*W);
  const c={...f.config,salt,symbol:'NEST'};const predicted=await f.factory.predictVault(f.owner.address,salt);
  await f.factory.createVaultInKind(b,c,f.revenue);
  const nested=await ethers.getContractAt('FusionVault',predicted);expect(await nested.collateralBalance(f.share.target)).eq(10n*W);
  expect(await f.vault.outstandingSupply()).eq(SEED);await assertBacking(f);
 });
 it('creates from quote with collateral cost separate from inventory funding and refunds the remainder',async()=>{
  const f=await fixture();const c={...f.config,salt:ethers.id('quote creation')};const before=await f.quote.balanceOf(f.owner.address);
  const v=await f.factory.predictVault(f.owner.address,c.salt);
  await f.factory.createVaultWithQuote(f.basket,c,f.revenue,500n*Q);
  expect(before-await f.quote.balanceOf(f.owner.address)).eq(310n*Q);
  expect(await f.quote.balanceOf(f.factory.target)).eq(0);expect(await f.quote.allowance(f.factory.target,f.adapter.target)).eq(0);
  expect(await (await ethers.getContractAt('FusionVault',v)).outstandingSupply()).eq(SEED);
 });
 it('does not issue an underbacked or underallocated launch and cannot reuse a creator salt',async()=>{
  const f=await fixture();await expect(f.factory.createVaultInKind(f.basket,f.config,f.revenue)).to.be.reverted;
  const c={...f.config,salt:ethers.id('underallocation'),protocolData:coder.encode(['uint256'],[9999n*W])};
  const predicted=await f.factory.predictVault(f.owner.address,c.salt),before=await f.asset.balanceOf(f.owner.address);
  await expect(f.factory.createVaultInKind(f.basket,c,f.revenue)).to.be.reverted;
  expect(await ethers.provider.getCode(predicted)).eq('0x');expect(await f.asset.balanceOf(f.owner.address)).eq(before);
 });
});
