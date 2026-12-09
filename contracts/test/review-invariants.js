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

// Independent stateful review: no accounting implementation is reproduced here.
// Each round-trip must preserve all other holders' per-share claims and cannot
// extract value from rounding, donated collateral, or unsynced quote receipts.
describe('Independent Fusion economic sequence review',function(){
 it('preserves holder backing and creator segregation through interleaved receipts, issuance, retirement and closure',async()=>{
  const f=await fixture({revenue:{denominator:7,accumulation:2,retirement:3,minStrategyQuote:1n}});
  await approveDepositor(f,f.user);await f.share.connect(f.user).approve(f.vault.target,ethers.MaxUint256);
  await f.share.approve(f.vault.target,ethers.MaxUint256);
  const donatedAsset=123456789n;
  await f.asset.transfer(f.vault.target,donatedAsset);
  const sizes=[11n,10n**10n+13n,W/3n,17n*W+13n];
  for(let i=0;i<12;i++){
   // Some receipts are deliberately unsynced before preview and issuance.
   await f.quote.transfer(f.vault.target,BigInt(i+1)*100003n);
   if(i%3===0)await f.vault.syncRevenue();
   const [pc,pa,pr]=await f.vault.pendingRevenue();
   const s0=await f.vault.outstandingSupply();
   const a0=await f.vault.collateralBalance(f.asset.target),q0=await f.vault.collateralBalance(f.quote.target);
   const ca0=await f.vault.accumulationCash()+pa,cr0=await f.vault.retirementCash()+pr;
   const creator0=await f.vault.creatorCredit()+pc;
   const userA=await f.asset.balanceOf(f.user.address),userQ=await f.quote.balanceOf(f.user.address);
   const shares=sizes[i%sizes.length];
   const amounts=[...await f.vault.previewDeposit(shares)];
   const [a,r]=await f.vault.previewStrategyCash(shares,true);
   await f.vault.connect(f.user).depositInKind(shares,amounts,a+r,f.config.deadline);
   const s1=await f.vault.outstandingSupply();
   expect((await f.vault.collateralBalance(f.asset.target))*s0).gte(a0*s1);
   expect((await f.vault.collateralBalance(f.quote.target))*s0).gte(q0*s1);
   expect((await f.vault.accumulationCash())*s0).gte(ca0*s1);
   expect((await f.vault.retirementCash())*s0).gte(cr0*s1);
   await f.vault.connect(f.user).redeemInKind(shares,f.basket.assets.map(()=>0),0,f.config.deadline);
   expect(await f.asset.balanceOf(f.user.address)).lte(userA);
   expect(await f.quote.balanceOf(f.user.address)).lte(userQ);
   expect(await f.vault.outstandingSupply()).eq(s0);
   expect(await f.vault.creatorCredit()).eq(creator0);
   expect(await f.asset.balanceOf(f.vault.target)-await f.vault.collateralBalance(f.asset.target)).eq(donatedAsset);
   await assertBacking(f);
  }
  // Pending native receipts cannot be skipped by issuance; a service outage
  // does not prevent existing holders from redeeming already delivered backing.
  await f.adapter.setOwed(f.vault.target,71n*Q);await f.adapter.setClaimsFail(true);
  await expect(f.vault.connect(f.user).depositInKind(W,f.basket.assets.map(()=>ethers.MaxUint256),ethers.MaxUint256,f.config.deadline))
   .to.be.revertedWithCustomError(f.vault,'DispatchRequired');
  await f.vault.redeemInKind(W,f.basket.assets.map(()=>0),0,f.config.deadline);
  await f.adapter.setClaimsFail(false);await f.vault.claimRevenue();
  // Retire from the market without moving backing: remaining claims increase.
  const s0=await f.vault.outstandingSupply(),a0=await f.vault.collateralBalance(f.asset.target);
  await f.vault.executeRetirement(2n*Q);
  expect(await f.vault.collateralBalance(f.asset.target)).eq(a0);
  expect(await f.vault.outstandingSupply()).eq(s0-2n*W);
  await assertBacking(f);
  // Acquire the rest of this test market. Native permanently locked seed dust
  // can make closure unreachable; this branch tests accounting when it is reachable.
  const marketShares=await f.share.balanceOf(f.execution.target);
  await f.quote.connect(f.user).approve(f.execution.target,ethers.MaxUint256);
  await f.execution.connect(f.user).exactOutput([key(f.quote.target,f.share.target)],f.quote.target,f.share.target,
   marketShares,ethers.MaxUint256,f.user.address,f.config.deadline);
  await f.vault.redeemInKind(await f.share.balanceOf(f.owner.address),f.basket.assets.map(()=>0),0,f.config.deadline);
  await f.vault.connect(f.user).redeemInKind(await f.share.balanceOf(f.user.address),f.basket.assets.map(()=>0),0,f.config.deadline);
  expect(await f.vault.closed()).eq(true);expect(await f.vault.outstandingSupply()).eq(0);
  expect(await f.vault.collateralBalance(f.asset.target)).eq(0);expect(await f.vault.collateralBalance(f.quote.target)).eq(0);
  expect(await f.vault.accumulationCash()).eq(0);expect(await f.vault.retirementCash()).eq(0);
  expect(await f.asset.balanceOf(f.vault.target)).eq(donatedAsset);await assertBacking(f);
  const credit=await f.vault.creatorCredit();await f.quote.transfer(f.vault.target,37n*Q+1n);await f.vault.syncRevenue();
  expect(await f.vault.creatorCredit()).eq(credit+37n*Q+1n);
  const creatorQ=await f.quote.balanceOf(f.owner.address);await f.vault.connect(f.attacker).forwardTaxRevenue();
  expect(await f.quote.balanceOf(f.owner.address)-creatorQ).eq(credit+37n*Q+1n);
  await expect(f.vault.connect(f.user).depositQuote(W,Q,f.config.deadline)).to.be.revertedWithCustomError(f.vault,'Inactive');
  await assertBacking(f);
 });
});
