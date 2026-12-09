const { expect } = require('chai');
const { ethers } = require('hardhat');
const managerArtifact = require('@uniswap/v4-core/out/PoolManager.sol/PoolManager.json');
const E=10n**18n;
async function deploy(name,...args) { const c=await(await ethers.getContractFactory(name)).deploy(...args);await c.waitForDeployment();return c; }
const v4 = pools => ({protocol:0,v4:pools,tokens:[],fees:[]});
async function fixture() {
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
  const c={name:'Index',symbol:'INDEX',metadataURI:'ipfs://fixture',salt:ethers.id('index'),assets:[asset.target,quote.target],amounts:[600000000n,250000000n],routes:[route,v4([])],maxQuote:900000000n,deadline};
  const predicted=await factory.predictVault(owner.address,c.salt);
  return {owner,user,manager,quote,asset,weth,router,executor,factory,c,predicted,deadline};
}
async function launched(){ const f=await fixture();await f.factory.createPortfolio(f.c);f.vault=await ethers.getContractAt('IndexVault',f.predicted);return f; }
async function clean(f){
  expect(await f.quote.balanceOf(f.executor.target)).eq(0);expect(await f.quote.balanceOf(f.factory.target)).eq(0);
  for(const t of [f.quote,f.asset]){expect(await t.allowance(f.vault.target,f.executor.target)).eq(0);expect(await t.allowance(f.executor.target,f.router.target)).eq(0);}
}
describe('Deposit-driven index shares',function(){
  it('creates only backed shares, all owned by depositor, refunds cap and has no reserve',async()=>{
    const f=await fixture(),before=await f.quote.balanceOf(f.owner.address);
    await expect(f.factory.createPortfolio(f.c)).emit(f.factory,'PortfolioCreated').withArgs(f.owner.address,f.predicted,f.predicted,850n*E,850000000n);
    f.vault=await ethers.getContractAt('IndexVault',f.predicted);
    expect(before-await f.quote.balanceOf(f.owner.address)).eq(850000000n);
    expect(await f.vault.totalSupply()).eq(850n*E);expect(await f.vault.balanceOf(f.owner.address)).eq(850n*E);
    expect(await f.vault.collateralBalance(f.asset.target)).eq(600000000n);expect(await f.vault.collateralBalance(f.quote.target)).eq(250000000n);
    expect(await f.factory.vaultOf(f.predicted)).eq(f.predicted);expect(await f.vault.name()).eq('Index');await clean(f);
  });
  it('grows past the initial supply with proportional deposits and burns on USDC redemption',async()=>{
    const f=await launched();await f.quote.connect(f.user).approve(f.vault.target,ethers.MaxUint256);
    const before=await f.quote.balanceOf(f.user.address);
    await f.vault.connect(f.user).depositQuote(1700n*E,1800000000n,f.deadline);
    expect(await f.vault.totalSupply()).eq(2550n*E);expect(await f.vault.balanceOf(f.user.address)).eq(1700n*E);
    expect(before-await f.quote.balanceOf(f.user.address)).eq(1700000000n);
    await f.vault.connect(f.user).redeemQuote(1700n*E,1700000000n,f.deadline);
    expect(await f.quote.balanceOf(f.user.address)).eq(before);expect(await f.vault.totalSupply()).eq(850n*E);await clean(f);
  });
  it('ignores donations before and after creation and closes on full redemption',async()=>{
    const f=await fixture();await f.quote.transfer(f.predicted,123);await f.asset.transfer(f.predicted,456);
    await f.factory.createPortfolio(f.c);f.vault=await ethers.getContractAt('IndexVault',f.predicted);
    await f.asset.transfer(f.predicted,789);
    expect([...await f.vault.previewDeposit(850n*E)]).deep.eq([600000000n,250000000n]);
    await f.vault.redeemInKind(850n*E,f.deadline);
    expect(await f.vault.totalSupply()).eq(0);expect(await f.vault.closed()).eq(true);
    expect(await f.asset.balanceOf(f.predicted)).eq(1245);expect(await f.quote.balanceOf(f.predicted)).eq(123);
    expect(await f.vault.collateralBalance(f.asset.target)).eq(0);
    await expect(f.vault.depositQuote(E,1000000,f.deadline)).revertedWithCustomError(f.vault,'Inactive');
  });
  it('rolls back failed creation and deposit caps without partial balances or shares',async()=>{
    const f=await fixture(),before=await f.quote.balanceOf(f.owner.address);
    await expect(f.factory.createPortfolio({...f.c,maxQuote:600000000n})).reverted;
    expect(await ethers.provider.getCode(f.predicted)).eq('0x');expect(await f.factory.isVault(f.predicted)).eq(false);
    expect(await f.quote.balanceOf(f.owner.address)).eq(before);
    await f.factory.createPortfolio(f.c);f.vault=await ethers.getContractAt('IndexVault',f.predicted);
    await f.quote.connect(f.user).approve(f.vault.target,ethers.MaxUint256);
    await expect(f.vault.connect(f.user).depositQuote(850n*E,600000000n,f.deadline)).reverted;
    expect(await f.vault.totalSupply()).eq(850n*E);expect(await f.vault.collateralBalance(f.asset.target)).eq(600000000n);await clean(f);
  });
  it('rolls back redemption minimum and rejects expired, duplicate, unauthorized creation',async()=>{
    const f=await launched();
    await expect(f.vault.redeemQuote(E,1000000000n,f.deadline)).reverted;
    expect(await f.vault.totalSupply()).eq(850n*E);expect(await f.vault.balanceOf(f.owner.address)).eq(850n*E);
    await expect(f.vault.redeemInKind(E,1)).revertedWithCustomError(f.vault,'Slippage');
    await expect(f.factory.createPortfolio({...f.c,salt:ethers.id('duplicate'),assets:[f.asset.target,f.asset.target],routes:[f.c.routes[0],f.c.routes[0]]})).reverted;
    const implementation=await ethers.getContractAt('IndexVault',await f.factory.implementation());
    await expect(implementation.initialize(f.owner.address,'X','X','',f.c.assets,f.c.amounts,f.c.routes,f.c.maxQuote,f.deadline)).revertedWithCustomError(implementation,'Unauthorized');
    await clean(f);
  });
  it('rounds deposit backing upward, redemption downward, and preserves final holder backing',async()=>{
    const f=await launched();await f.asset.connect(f.user).approve(f.vault.target,ethers.MaxUint256);await f.quote.connect(f.user).approve(f.vault.target,ethers.MaxUint256);
    expect([...await f.vault.previewDeposit(1)]).deep.eq([1n,1n]);
    await f.vault.connect(f.user).depositInKind(1,f.deadline);
    expect(await f.vault.totalSupply()).eq(850n*E+1n);
    await expect(f.vault.connect(f.user).redeemInKind(1,f.deadline)).revertedWithCustomError(f.vault,'InvalidAmount');
    await f.vault.connect(f.user).transfer(f.owner.address,1);
    await f.vault.redeemInKind(850n*E+1n,f.deadline);
    expect(await f.vault.closed()).eq(true);expect(await f.quote.balanceOf(f.vault.target)).eq(0);expect(await f.asset.balanceOf(f.vault.target)).eq(0);
  });
  it('supports a mixed V3 and real V4 basket throughout mint and reverse redemption',async()=>{
    const f=await fixture(),native=await deploy('FusionTestToken','V4',18);
    const harness=await deploy('ExecutionLiquidityHarness',f.manager.target);
    const [currency0,currency1]=[f.quote.target,native.target].sort((a,b)=>BigInt(a)<BigInt(b)?-1:1);
    const key={currency0,currency1,fee:3000,tickSpacing:60,hooks:ethers.ZeroAddress};
    await native.mint(f.owner.address,10n**27n);
    await native.approve(harness.target,ethers.MaxUint256);await f.quote.approve(harness.target,ethers.MaxUint256);
    await f.manager.initialize(key,1n<<96n);await harness.provideV4(key,10n**24n);
    await f.factory.createPortfolio({...f.c,assets:[f.asset.target,native.target],routes:[f.c.routes[0],v4([key])]});
    f.vault=await ethers.getContractAt('IndexVault',f.predicted);
    const supply=await f.vault.totalSupply();
    await f.quote.connect(f.user).approve(f.vault.target,ethers.MaxUint256);
    await f.vault.connect(f.user).depositQuote(supply,900000000n,f.deadline);
    expect(await f.vault.totalSupply()).eq(supply*2n);
    expect(await f.vault.collateralBalance(native.target)).eq(500000000n);
    const before=await f.quote.balanceOf(f.user.address);
    await f.vault.connect(f.user).redeemQuote(supply,800000000n,f.deadline);
    expect(await f.quote.balanceOf(f.user.address)-before).greaterThan(800000000n);
    expect(await f.vault.totalSupply()).eq(supply);expect(await f.vault.collateralBalance(native.target)).eq(250000000n);
    expect(await native.allowance(f.vault.target,f.executor.target)).eq(0);await clean(f);
  });
});
