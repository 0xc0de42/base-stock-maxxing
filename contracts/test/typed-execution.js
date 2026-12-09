const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const managerArtifact = require("@uniswap/v4-core/out/PoolManager.sol/PoolManager.json");
const E = 10n ** 18n;
const ZERO = ethers.ZeroAddress;
const CAP = 10000n * E;
const SEED = 1000n * E;

async function deploy(name, ...args) {
  const contract = await (await ethers.getContractFactory(name)).deploy(...args);
  await contract.waitForDeployment();
  return contract;
}
function key(a, b) {
  const [currency0, currency1] = [a,b].sort((x,y) => BigInt(x) < BigInt(y) ? -1 : 1);
  return { currency0, currency1, fee: 3000, tickSpacing: 60, hooks: ZERO };
}
function v3(tokens, fees) { return { protocol: 1, v4: [], tokens, fees }; }
function v4(pools) { return { protocol: 0, v4: pools, tokens: [], fees: [] }; }
async function fixture() {
  const [owner, user] = await ethers.getSigners();
  const manager = await new ethers.ContractFactory(managerArtifact.abi, managerArtifact.bytecode.object, owner).deploy(owner.address);
  await manager.waitForDeployment();
  const quote = await deploy("FusionTestToken", "USDC", 18);
  const weth = await deploy("FusionTestToken", "WETH", 18);
  const asset = await deploy("FusionTestToken", "LEGACY", 18);
  const native = await deploy("FusionTestToken", "V4", 18);
  const registry = await deploy("TypedTestV3Factory");
  const router = await deploy("TypedTestV3Router", registry.target, weth.target);
  const pools = [];
  for (const [a,b,fee] of [[quote,asset,3000],[quote,weth,500],[weth,asset,10000]]) {
    const pool = await deploy("TypedTestV3Pool", a.target, b.target, fee);
    await registry.setPool(a.target,b.target,fee,pool.target);
    pools.push(pool);
  }
  const execution = await deploy("FusionExecutor",manager.target,[],registry.target,router.target,weth.target);
  const harness = await deploy("ExecutionLiquidityHarness",manager.target);
  for (const t of [quote,weth,asset,native]) {
    await t.mint(owner.address,10n**30n);
    await t.mint(router.target,10n**30n);
    await t.mint(user.address,10000n*E);
    await t.approve(execution.target,ethers.MaxUint256);
    await t.approve(harness.target,ethers.MaxUint256);
  }
  const poolKey = key(quote.target,native.target);
  await manager.initialize(poolKey,1n<<96n);
  await harness.provideV4(poolKey,10n**24n);
  const direct = v3([quote.target,asset.target],[3000]);
  const viaWeth = v3([quote.target,weth.target,asset.target],[500,10000]);
  const deadline = (await ethers.provider.getBlock("latest")).timestamp + 86400;
  return { owner,user,manager,quote,weth,asset,native,registry,router,execution,pools,poolKey,direct,viaWeth,deadline };
}
async function launchedFixture() {
  const f = await fixture();
  f.guard = await deploy("FusionTestGuard");
  const inventory = await deploy("FusionInventory",f.manager.target);
  const adapter = await deploy("FusionTestLaunchAdapter",f.manager.target,f.execution.target);
  const impl = await deploy("FusionVault",f.quote.target,CAP,adapter.target,f.execution.target,f.guard.target,inventory.target);
  f.factory = await deploy("FusionFactory",impl.target);
  const entries = [
    { asset:f.asset.target, amount:100n*E, route:f.viaWeth },
    { asset:f.native.target, amount:100n*E, route:v4([f.poolKey]) },
  ].sort((a,b)=>BigInt(a.asset)<BigInt(b.asset)?-1:1);
  f.basket = { assets:entries.map(e=>e.asset), amounts:entries.map(e=>e.amount), routes:entries.map(e=>e.route) };
  f.config = { name:"Mixed",symbol:"MIX",metadataURI:"ipfs://fixture",salt:ethers.id("typed"),
    maxSupply:CAP,seedShares:SEED,minCreatorShares:900n*E,quoteBudget:10n*E,deadline:f.deadline,
    protocolData:ethers.AbiCoder.defaultAbiCoder().encode(["uint256"],[100n*E]) };
  f.revenue = {denominator:10000,accumulation:4000,retirement:0,minStrategyQuote:1};
  await f.quote.approve(f.factory.target,ethers.MaxUint256);
  const address = await f.factory.predictVault(f.owner.address,f.config.salt);
  await f.factory.createVaultWithRoutes(f.basket,f.config,f.revenue,1000n*E);
  f.vault = await ethers.getContractAt("FusionVault",address);
  f.share = await ethers.getContractAt("FusionTestToken",await f.vault.token());
  return f;
}

describe("Typed V3/V4 basket execution", function() {
  for (const routeName of ["direct","viaWeth"]) {
    it(`buys exact output on ${routeName}, refunds the cap and preserves donated funds`,async()=>{
      const f=await fixture();
      await f.quote.transfer(f.execution.target,17n);
      const before=await f.quote.balanceOf(f.owner.address);
      const output=await f.asset.balanceOf(f.user.address);
      await f.execution.exactOutputTyped(f[routeName],f.quote.target,f.asset.target,E,3n*E,f.user.address,f.deadline);
      expect(before-await f.quote.balanceOf(f.owner.address)).eq(E);
      expect(await f.asset.balanceOf(f.user.address)-output).eq(E);
      expect(await f.quote.balanceOf(f.execution.target)).eq(17n);
      expect(await f.quote.allowance(f.execution.target,f.router.target)).eq(0n);
      const route=f[routeName];
      const expected=ethers.solidityPacked(
        route.tokens.flatMap((_,i)=>i===route.tokens.length-1?["address"]:["address","uint24"]),
        [...route.tokens].reverse().flatMap((t,i)=>i===route.tokens.length-1?[t]:[t,route.fees[route.fees.length-1-i]]));
      expect(await f.router.lastPath()).eq(expected);
    });
  }
  for (const routeName of ["direct", "viaWeth"]) {
    it(`sells reverse ${routeName} with reversed fees and preserves balances`, async () => {
      const f = await fixture();
      const route = f[routeName];
      const beforeIn = await f.asset.balanceOf(f.owner.address);
      const beforeOut = await f.quote.balanceOf(f.user.address);
      await f.asset.transfer(f.execution.target, 17n);
      await f.execution.exactInputReverseV3(route, f.asset.target, f.quote.target, E, E, f.user.address, f.deadline);
      expect(beforeIn - await f.asset.balanceOf(f.owner.address)).eq(E + 17n);
      expect(await f.quote.balanceOf(f.user.address) - beforeOut).eq(E);
      expect(await f.asset.balanceOf(f.execution.target)).eq(17n);
      expect(await f.asset.allowance(f.execution.target, f.router.target)).eq(0);
      expect(await f.router.lastPath()).eq(ethers.solidityPacked(
        route.tokens.flatMap((_,i) => i === route.tokens.length-1 ? ["address"] : ["address","uint24"]),
        [...route.tokens].reverse().flatMap((t,i) => i === route.tokens.length-1 ? [t] : [t,route.fees[route.fees.length-1-i]])));
    });
  }
  it("rejects malformed, non-WETH, unavailable, expired and underfunded paths atomically",async()=>{
    const f=await fixture();
    const before=await f.quote.balanceOf(f.owner.address);
    for (const bad of [
      {...f.viaWeth,v4:[f.poolKey]},
      v3([f.quote.target,f.native.target,f.asset.target],[500,10000]),
      v3([f.quote.target,f.weth.target,f.quote.target],[500,500]),
      v3([f.quote.target,f.asset.target],[]),
    ]) await expect(f.execution.validateTypedRoute(bad,f.quote.target,f.asset.target)).reverted;
    await expect(f.execution.exactOutputTyped(f.direct,f.quote.target,f.asset.target,E,1,f.user.address,f.deadline)).reverted;
    await expect(f.execution.exactInputTyped(f.direct,f.quote.target,f.asset.target,E,2n*E,f.user.address,f.deadline)).reverted;
    await expect(f.execution.exactInputTyped(f.direct,f.quote.target,f.asset.target,E,0,f.user.address,1)).reverted;
    await f.pools[0].setLiquidity(0);
    await expect(f.execution.validateTypedRoute(f.direct,f.quote.target,f.asset.target)).reverted;
    expect(await f.quote.balanceOf(f.owner.address)).eq(before);
    expect(await f.quote.allowance(f.execution.target,f.router.target)).eq(0n);
  });
  it("rejects a router that delivers less than the promised output",async()=>{
    const f=await fixture();
    await f.router.setShortOutput(true);
    const before=await f.quote.balanceOf(f.owner.address);
    await expect(f.execution.exactOutputTyped(f.direct,f.quote.target,f.asset.target,E,2n*E,f.user.address,f.deadline))
      .revertedWithCustomError(f.execution,"BalanceMismatch");
    expect(await f.quote.balanceOf(f.owner.address)).eq(before);
  });
  it("supports typed and legacy V4 calls with the official PoolManager",async()=>{
    const f=await fixture();
    for (const typed of [true,false]) {
      const before=await f.native.balanceOf(f.owner.address);
      if(typed) await f.execution.exactOutputTyped(v4([f.poolKey]),f.quote.target,f.native.target,E,2n*E,f.owner.address,f.deadline);
      else await f.execution.exactOutput([f.poolKey],f.quote.target,f.native.target,E,2n*E,f.owner.address,f.deadline);
      expect(await f.native.balanceOf(f.owner.address)-before).eq(E);
    }
  });
  it("stores mixed routes, deposits and redeems through the committed reverse paths",async()=>{
    const f=await launchedFixture();
    expect(await f.factory.executionVersion()).eq(2);
    expect((await f.vault.executionRoute(f.asset.target)).protocol).eq(1);
    expect((await f.vault.executionRoute(f.native.target)).protocol).eq(0);
    expect((await f.vault.route(f.asset.target)).length).eq(0);
    expect(await f.quote.allowance(f.factory.target,f.execution.target)).eq(0);
    for(const a of f.basket.assets) expect(await f.vault.collateralBalance(a)).eq(100n*E);
    await f.quote.connect(f.user).approve(f.vault.target,100n*E);
    const before=await f.quote.balanceOf(f.user.address);
    await f.vault.connect(f.user).depositQuote(100n*E,100n*E,f.deadline);
    expect(before-await f.quote.balanceOf(f.user.address)).lt(21n*E);
    expect(await f.share.balanceOf(f.user.address)).eq(100n*E);
    await f.share.connect(f.user).approve(f.vault.target,100n*E);
    await expect(f.vault.connect(f.user).redeemQuote(100n*E,100n*E,f.deadline)).reverted;
    expect(await f.share.balanceOf(f.user.address)).eq(100n*E);
    await f.vault.connect(f.user).redeemQuote(100n*E,19n*E,f.deadline);
    expect(await f.share.balanceOf(f.user.address)).eq(0);
    expect(await f.vault.outstandingSupply()).eq(SEED);
    for(const a of f.basket.assets) expect(await f.vault.collateralBalance(a)).eq(100n*E);
    expect(await f.quote.allowance(f.vault.target,f.execution.target)).eq(0);
    expect(await f.asset.allowance(f.vault.target,f.execution.target)).eq(0);
  });
  it("rolls back the entire mixed creation when the total input cap is exceeded",async()=>{
    const f=await launchedFixture();
    const config={...f.config,salt:ethers.id("failed typed launch")};
    const address=await f.factory.predictVault(f.owner.address,config.salt);
    const before=await f.quote.balanceOf(f.owner.address);
    await expect(f.factory.createVaultWithRoutes(f.basket,config,f.revenue,110n*E)).reverted;
    expect(await ethers.provider.getCode(address)).eq("0x");
    expect(await f.factory.isVault(address)).eq(false);
    expect(await f.quote.balanceOf(f.owner.address)).eq(before);
    expect(await f.asset.balanceOf(address)).eq(0);
    expect(await f.native.balanceOf(address)).eq(0);
  });
  it("uses the stored V3 route for accumulation under the existing oracle cap",async()=>{
    const f=await launchedFixture();
    for(const a of f.basket.assets) await f.guard.set(a,2n*10n**36n);
    await f.quote.transfer(f.vault.target,100n*E);
    await network.provider.send("evm_increaseTime",[1801]);
    await network.provider.send("evm_mine");
    await f.vault.executeAccumulation(E/100n);
    for(const a of f.basket.assets) expect(await f.vault.collateralBalance(a)).eq(101n*E);
    expect(await f.vault.accumulationCash()).lt(40n*E);
  });
});
