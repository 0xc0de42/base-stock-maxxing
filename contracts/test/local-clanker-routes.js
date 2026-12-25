const { expect } = require('chai');
const { ethers, network } = require('hardhat');
const { BASE_CLANKER_DEPLOYMENTS } = require('../../packages/catalog-domain/src/clanker-deployments.ts');
const { deploymentMode } = require('../../scripts/contracts/deploy-v6-browser.cts');
const { checkPreview, clanker, marketDigest, marketRoute, routeHash, simulateCreation } =
  require('../../scripts/contracts/v6-browser-fixture.cts');
const [stock, leafStock] = require('../../backend/src/catalog/cstockPools.json').pools;

const issuers = Object.fromEntries(BASE_CLANKER_DEPLOYMENTS.map(x => [x.version, x.factory]));
const usdc = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const weth = '0x4200000000000000000000000000000000000006';
const manager = '0x498581fF718922c3f8e6A244956aF099B2652b2b';
const hook = '0x5E320eA6278107968C119942E57d876c5F922AcC';
const reviewed = '0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC';
const positions = '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1';
const v3 = '0x33128a8fC17869897dcE68Ed026d694621f6FDfD';
const router = '0x2626664c2603336E57B271c5C0b26F421741e481';
const aero = '0x9CB220581b91b0C83223012FE69688b92aD07a76';
const zero = ethers.ZeroAddress;
const fees = { depositRate: 2_000_000, withdrawalRate: 2_000_000, accumulationBps: 7_000 };

function key(a, b, fee, tickSpacing, hooks) {
  const [currency0, currency1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return { currency0, currency1, fee, tickSpacing, hooks };
}
function pathV4(...v4) { return { protocol: 0, v4, tokens: [], fees: [] }; }

async function deploy(name, ...args) {
  const contract = await ethers.deployContract(name, args);
  return contract.waitForDeployment();
}

// The tests run against the ephemeral Hardhat chain only. At each Base address
// install a test double for the particular public getter or swap ABI under test.
async function install(address, name, ...args) {
  const source = await deploy(name, ...args);
  await network.provider.send('hardhat_setCode', [address, await ethers.provider.getCode(source.target)]);
  return ethers.getContractAt(name, address);
}

describe('Local append-only Clanker routes', function () {
  let snapshot, verifier, investor, treasury, routes, factory, quote, wrapped, registry, swaps, market;
  let poolState, locker, v5, nft, deadline, token, path, stocks, stockToken;

  before(async function () {
    snapshot = await network.provider.send('evm_snapshot');
    [verifier, investor, treasury] = await ethers.getSigners();
    quote = await install(usdc, 'ExecutionTestToken', 'USDC', 6);
    wrapped = await install(weth, 'ExecutionTestToken', 'WETH', 18);
    registry = await install(v3, 'TypedTestV3Factory');
    swaps = await install(router, 'TypedTestV3Router', v3, weth);
    await swaps.setNumerator(1);
    nft = await install(positions, 'RoutePositions');
    poolState = await install(manager, 'RoutePoolState');
    locker = await install(issuers.v4, 'RouteV4Registry');
    await install(reviewed, 'ClankerManagerMock');
    v5 = await install(issuers.v5, 'RouteV5Registry', manager, hook);
    const native = await install(hook, 'ClankerHookMock', manager, zero);
    await native.wire(issuers.v5, zero);
    for (const legacy of ['v0', 'v1', 'v2', 'v3', 'v3 presale', 'v3.1']) {
      await install(issuers[legacy], 'RouteV3Registry');
    }
    const cl = await install(aero, 'VaultCLFactoryMock');
    stockToken = await install(stock.address, 'ExecutionTestToken', stock.symbol, 8);
    const stockPool = await install(stock.pool, 'VaultCLPoolMock', usdc, stock.address);
    await stockPool.setLiquidity(1);
    await cl.setPool(usdc, stock.address, 10, stock.pool);
    await stockToken.mint(stock.pool, 100_000_000);
    const underlying = await install(leafStock.address, 'ExecutionTestToken', leafStock.symbol, 8);
    const leafPool = await install(leafStock.pool, 'VaultCLPoolMock', usdc, leafStock.address);
    await leafPool.setLiquidity(1);
    await cl.setPool(usdc, leafStock.address, 10, leafStock.pool);
    await underlying.mint(leafStock.pool, 100_000_000);
    stocks = await deploy('AeroStockExecutor', aero, usdc, [stock.address, leafStock.address], [stock.pool, leafStock.pool]);
    market = await deploy('FusionExecutor', manager, [hook, reviewed], v3, router, weth);
    routes = await deploy('LocalClankerVaultExecution', usdc, stocks.target, market.target, issuers.v5, verifier.address);
    factory = await deploy('LocalClankerVaultFactory', usdc, routes.target, treasury.address);
    for (const address of [verifier.address, investor.address, stock.pool, router]) {
      await quote.mint(address, 100_000_000);
    }
    const bridge = await deploy('RouteV3Pool', usdc, weth, 100, 1);
    await registry.setPool(usdc, weth, 100, bridge.target);
    deadline = (await ethers.provider.getBlock('latest')).timestamp + 600;
  });
  after(async function () { await network.provider.send('evm_revert', [snapshot]); });
  beforeEach(async function () {
    token = await deploy('ExecutionTestToken', 'TEST', 18);
    await token.mint(router, 100_000_000);
    path = { protocol: 1, tokens: [usdc, weth, token.target], fees: [100, 10000], v4: [] };
  });

  async function registerPosition(version, direct = false) {
    const paired = direct ? usdc : weth;
    if (direct) path = { ...path, tokens: [usdc, token.target], fees: [10000] };
    const pool = await deploy('RouteV3Pool', paired, token.target, 10000, 200);
    await registry.setPool(paired, token.target, 10000, pool.target);
    await nft.set(11, token.target, paired, 10000);
    const issuer = await ethers.getContractAt('RouteV3Registry', issuers[version]);
    await issuer.set(token.target, 11);
    return pool;
  }

  it('requires the canonical executor configuration and preserves the v5 launch ABI', async function () {
    expect(await routes.verifier()).to.equal(verifier.address);
    expect(await routes.routePolicyVersion()).to.equal(1);
    expect(await factory.executionVersion()).to.equal(5);
    expect(await factory.executor()).to.equal(routes.target);
    expect(await routes.stockPool(stock.address)).to.equal(stock.pool);
    const bad = await deploy('FusionExecutor', manager, [hook], v3, router, weth);
    await expect(deploy('LocalClankerVaultExecution', usdc, stocks.target, bad.target, issuers.v5, verifier.address))
      .to.be.revertedWithCustomError(routes, 'InvalidConfiguration');
    await expect(deploy('LocalClankerVaultExecution', usdc, stocks.target, market.target, issuers.v5, zero))
      .to.be.revertedWithCustomError(routes, 'InvalidConfiguration');
  });

  for (const version of ['v0', 'v1', 'v2', 'v3', 'v3 presale', 'v3.1']) {
    it('pins ' + version + ' to the original position and reverses the exact fee order', async function () {
      const direct = version === 'v2';
      const eventOnly = version === 'v0' || version === 'v1';
      await registerPosition(version, direct);
      const issuer = issuers[version];
      const register = id => routes.registerRoute(token.target, issuer, path, id, deadline);
      await expect(register(eventOnly ? 0 : 11)).to.be.revertedWithCustomError(routes, 'InvalidProvenance');
      const routeType = routes.interface.getFunction('registerRoute').inputs[2];
      const digest = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode([routeType], [path]));
      await expect(register(eventOnly ? 11 : 0)).to.emit(routes, 'RouteRegistered')
        .withArgs(token.target, issuer, digest, 11);
      expect(await routes.routeDigest(token.target)).to.equal(digest);
      expect((await routes.legacyRoute(token.target)).tokens).to.deep.equal(path.tokens);
      await expect(register(0)).to.be.revertedWithCustomError(routes, 'AlreadyRegistered');

      await quote.approve(routes.target, 1000);
      await routes.exactOutput(token.target, 750, 1000, investor.address, deadline);
      expect(await token.balanceOf(investor.address)).to.equal(750);
      await token.connect(investor).approve(routes.target, 750);
      await routes.connect(investor).sell(token.target, 750, 750, verifier.address, deadline);
      const expected = direct
        ? ethers.solidityPacked(['address', 'uint24', 'address'], [token.target, 10000, usdc])
        : ethers.solidityPacked(['address', 'uint24', 'address', 'uint24', 'address'], [token.target, 10000, weth, 100, usdc]);
      expect(await swaps.lastPath()).to.equal(expected);
      expect(await token.allowance(routes.target, market.target)).to.equal(0);
      expect(await quote.allowance(market.target, router)).to.equal(0);
      expect(await wrapped.balanceOf(routes.target)).to.equal(0);
    });
  }

  it('rejects stale or unauthorized attestations, absent origins, other positions and malformed paths', async function () {
    const pool = await registerPosition('v3');
    const register = (issuer, candidate = path, id = 0, until = deadline) =>
      routes.registerRoute(token.target, issuer, candidate, id, until);
    await expect(routes.connect(investor).registerRoute(token.target, issuers.v3, path, 0, deadline))
      .to.be.revertedWithCustomError(routes, 'InvalidAttestation');
    for (const time of [1, deadline + 1200]) await expect(register(issuers.v3, path, 0, time))
      .to.be.revertedWithCustomError(routes, 'InvalidAttestation');
    for (const issuer of [issuers.v2, token.target, issuers.v5]) {
      await expect(register(issuer)).to.be.revertedWithCustomError(routes, 'InvalidProvenance');
    }
    await nft.set(14, weth, stock.address, 10000);
    await expect(register(issuers.v1, path, 14)).to.be.revertedWithCustomError(routes, 'InvalidPool');
    for (const invalid of [
      { ...path, tokens: [usdc, stock.address, token.target] },
      { ...path, fees: [100, 3000] }, { ...path, tokens: [token.target, weth, usdc] },
      { ...path, v4: [key(usdc, token.target, 3000, 60, zero)] },
    ]) await expect(register(issuers.v3, invalid)).to.be.revertedWithCustomError(market, 'InvalidRoute');
    await pool.setLiquidity(0);
    await expect(register(issuers.v3)).to.be.revertedWithCustomError(market, 'InvalidRoute');
    const mismatch = await deploy('RouteV3Pool', weth, token.target, 10000, 1);
    await registry.setPool(weth, token.target, 10000, mismatch.target);
    await expect(register(issuers.v3)).to.be.revertedWithCustomError(routes, 'InvalidPool');
    expect(await routes.routeDigest(token.target)).to.equal(ethers.ZeroHash);
    expect(await routes.isAssetSupported(token.target)).to.equal(false);
  });

  it('requires an initialized locker-bound V4 key and a reviewed WETH bridge', async function () {
    const bridge = key(usdc, weth, 3000, 60, zero);
    const last = key(weth, token.target, 0x800000, 200, reviewed);
    const register = (first, final) => routes.registerRoute(token.target, issuers.v4, pathV4(first, final), 0, deadline);
    await locker.set(token.target, last);
    await poolState.setLiquidity(bridge, 1);
    await expect(register(bridge, last)).to.be.revertedWithCustomError(routes, 'InvalidPool');
    await poolState.setLiquidity(last, 1);
    await expect(register({ ...bridge, fee: 500 }, last)).to.be.revertedWithCustomError(routes, 'InvalidPool');
    await expect(register(bridge, { ...last, hooks: token.target })).to.be.revertedWithCustomError(market, 'InvalidRoute');
    await locker.set(token.target, { ...last, tickSpacing: 60 });
    await expect(register(bridge, last)).to.be.revertedWithCustomError(routes, 'InvalidPool');
    await locker.set(token.target, last);
    await register(bridge, last);
    expect((await routes.legacyRoute(token.target)).v4[1].hooks).to.equal(reviewed);
    expect(await routes.assetKind(token.target)).to.equal(3);
  });

  it('retains the native V5 direct-route reader and rejects a substituted pool', async function () {
    const asset = await deploy('ClankerTokenMock', issuers.v5, 'Token', 'CL', 1, false);
    const native = key(asset.target, usdc, 0, 200, hook);
    const alternative = { ...native, tickSpacing: 60 };
    await v5.set(asset.target, usdc, native);
    for (const pool of [native, alternative]) await poolState.setLiquidity(pool, 1);
    await expect(routes.registerRoute(asset.target, issuers.v5, pathV4(alternative), 0, deadline))
      .to.be.revertedWithCustomError(routes, 'InvalidProvenance');
    await routes.registerRoute(asset.target, issuers.v5, pathV4(native), 0, deadline);
    expect(await routes.assetKind(asset.target)).to.equal(2);
    expect(await routes.clankerTickSpacing(asset.target)).to.equal(200);
  });

  it('registers the V6 browser AX1 market only with active liquidity at the original pool', async function () {
    const ax1 = '0x0947FB7076BFa307796F8fd533055f6016C6cccC';
    expect(clanker).to.equal(ax1);
    await install(ax1, 'ClankerTokenMock', issuers.v5, 'AX1', 'AX1', 1, false);
    const native = key(ax1, usdc, 0, 200, hook);
    await v5.set(ax1, usdc, native);
    await poolState.setLiquidity(native, 0);
    const register = () => routes.registerRoute(clanker, issuers.v5, marketRoute, 0, deadline);
    await expect(register()).to.be.revertedWithCustomError(routes, 'InvalidPool');
    await poolState.setLiquidity(native, 1);
    await expect(register()).to.emit(routes, 'RouteRegistered').withArgs(ax1, issuers.v5, marketDigest, 0);
    expect(await routes.assetKind(ax1)).to.equal(2n);
  });

  it('previews exact mixed creation, a second deposit and sale without persisting state', async function () {
    const preview = await deploy('LocalVaultPreview', factory.target);
    await quote.approve(preview.target, 10_000_000);
    await registerPosition('v3');
    await routes.registerRoute(token.target, issuers.v3, path, 0, deadline);
    const draft = {
      name: 'Test', symbol: 'MIX', metadataURI: '', salt: ethers.id('preview'),
      assets: [stock.address, token.target], amounts: [980_000, 2_940_000],
      maxQuote: 5_000_000, deadline, fees,
    };
    const creation = changes => factory.interface.encodeFunctionData('createPortfolio', [{ ...draft, ...changes }]);
    const simulate = preview.connect(ethers.provider).simulate;
    const run = data => simulate.staticCall(data, { from: zero });
    const predicted = await factory.predictVault(preview.target, draft.salt);
    const before = await quote.balanceOf(verifier.address);
    const data = creation({});
    const result = await run(data);
    expect(result.target).to.equal(factory.target);
    expect(result.creationHash).to.equal(ethers.keccak256(data));
    expect(result.spent).to.equal(4_000_000);
    expect(result.shares).to.equal(392n * 10n ** 16n);
    expect(result.deposited).to.be.greaterThan(2_000_000);
    expect(result.received).to.be.greaterThan(0);
    expect(await quote.balanceOf(verifier.address)).to.equal(before);
    expect(await quote.allowance(verifier.address, preview.target)).to.equal(10_000_000);
    expect(await factory.isVault(predicted)).to.equal(false);
    expect(await ethers.provider.getCode(predicted)).to.equal('0x');
    await expect(preview.simulate(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
    for (const invalid of ['0x00000000' + data.slice(10), data + '00', creation({ maxQuote: 4_999_999 })])
      await expect(run(invalid)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
    await expect(run(creation({ amounts: [3_000_000, 3_000_000] }))).to.be.revertedWithCustomError(preview, 'PurchaseFailed');
    // A one-unit token rounds down to zero in the second holder's redemption.
    const holder = await ethers.getContractFactory('LocalPreviewHolder');
    await expect(run(creation({ amounts: [1, 2_940_000] }))).to.be.revertedWithCustomError(holder, 'SaleFailed');
    // Both purchases succeed, but the router cannot settle the second holder's token sale.
    await swaps.setNumerator(2);
    await expect(run(creation({ amounts: [980_000, 2] }))).to.be.revertedWithCustomError(holder, 'SaleFailed');
    // Rounding the one-unit purchase up again plus the accrued cash exceeds the second cap.
    await swaps.setNumerator(4_900_000);
    await expect(run(creation({ assets: [token.target], amounts: [1] }))).to.be.revertedWithCustomError(holder, 'DepositFailed');
    await swaps.setNumerator(1);
  });

  describe('Local nested vault preview', function () {
    const cap = 5_000_000n;
    let saved, preview, leaf, draft, pool;
    const encode = (changes = {}) => factory.interface.encodeFunctionData('createPortfolio', [{ ...draft, ...changes }]);
    const run = data => preview.connect(ethers.provider).simulate.staticCall(data, { from: zero });

    beforeEach(async function () {
      saved = await network.provider.send('evm_snapshot');
      pool = await registerPosition('v3');
      await routes.registerRoute(token.target, issuers.v3, path, 0, deadline);
      preview = await deploy('LocalVaultPreview', factory.target);
      await quote.approve(preview.target, cap * 2n);
      const seed = { name: 'Leaf', symbol: 'LEAF', metadataURI: '', salt: ethers.id('preview-leaf'),
        assets: [leafStock.address], amounts: [1_960_000], maxQuote: cap, deadline, fees };
      await quote.approve(factory.target, cap);
      await factory.createPortfolio(seed);
      leaf = await ethers.getContractAt('ClankerVault', await factory.predictVault(verifier.address, seed.salt));
      draft = { ...seed, name: 'Parent', symbol: 'MIX', salt: ethers.id('preview-nested'),
        assets: [stock.address, token.target, leaf.target], amounts: [980_000n, 980_000n, 98n * 10n ** 16n] };
    });
    afterEach(async function () { await network.provider.send('evm_revert', [saved]); });

    it('simulates a three-leg nested launch and a second holder round trip without writing to the chain', async function () {
      const predicted = await factory.predictVault(preview.target, draft.salt);
      const chainState = async () => [
        await ethers.provider.getBlockNumber(), await quote.balanceOf(verifier.address),
        await quote.allowance(verifier.address, preview.target), await quote.balanceOf(preview.target),
        await leaf.totalSupply(), await leaf.cashBalance(), await leaf.collateralBalance(leafStock.address),
        await stockToken.balanceOf(stock.pool), await token.balanceOf(router),
      ];
      const before = await chainState();
      const data = encode();
      const result = await run(data);
      expect(result.target).to.equal(factory.target);
      expect(result.creationHash).to.equal(ethers.keccak256(data));
      // Half the leaf supply costs half its backing plus half its 21,000 cash, grossed up for its deposit fee.
      const principal = 1_960_000n + (990_500n * 100n + 97n) / 98n;
      expect(result.shares).to.equal(principal * 10n ** 12n);
      expect(result.spent).to.equal((principal * 100n + 97n) / 98n);
      expect(result.deposited).to.be.greaterThan(result.spent / 2n).and.at.most(cap);
      expect(result.received).to.be.greaterThan(0n).and.lessThan(result.deposited);
      // Changing only the fee split must invalidate the reviewed hash.
      const split = encode({ fees: { ...fees, accumulationBps: 4_000 } });
      expect((await run(split)).creationHash).to.equal(ethers.keccak256(split)).and.not.equal(result.creationHash);
      expect(await factory.isVault(predicted)).to.equal(false);
      expect(await ethers.provider.getCode(predicted)).to.equal('0x');
      expect(await chainState()).to.deep.equal(before);
    });

    it('has the same runtime code for every factory and funder, and needs a deployed factory', async function () {
      const { deployedBytecode } = await require('hardhat').artifacts.readArtifact('LocalVaultPreview');
      const otherFactory = await deploy('LocalClankerVaultFactory', usdc, routes.target, investor.address);
      const other = await ethers.deployContract('LocalVaultPreview', [otherFactory.target], investor);
      for (const [deployed, target, funder] of [[preview, factory, verifier], [other, otherFactory, investor]]) {
        expect(await ethers.provider.getCode(deployed.target)).to.equal(deployedBytecode);
        expect(await deployed.factory()).to.equal(target.target);
        expect(await deployed.funder()).to.equal(funder.address);
      }
      await expect(deploy('LocalVaultPreview', investor.address)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
    });

    it('rejects a foreign leaf, malformed calls and an unfunded plain preview', async function () {
      const data = encode();
      await expect(preview.simulate(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      for (const invalid of ['0x', '0x00000000' + data.slice(10), data + '00', encode({ maxQuote: cap - 1n })]) {
        await expect(run(invalid)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      }
      const other = await deploy('LocalClankerVaultFactory', usdc, routes.target, treasury.address);
      await quote.approve(other.target, cap);
      await other.createPortfolio({ ...draft, assets: [stock.address], amounts: [980_000] });
      const foreign = await other.predictVault(verifier.address, draft.salt);
      await expect(run(encode({ assets: [foreign], amounts: [10n ** 17n] })))
        .to.be.revertedWithCustomError(preview, 'PurchaseFailed');
      await quote.approve(preview.target, cap * 2n - 1n);
      await expect(run(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      await quote.approve(preview.target, cap * 2n);
      await quote.transfer(investor.address, await quote.balanceOf(verifier.address) - cap);
      await expect(run(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
    });

    it('rejects a plain basket with missing liquidity, too high a cost or a zero direct or child exit leg', async function () {
      const holder = await ethers.getContractFactory('LocalPreviewHolder');
      for (const amounts of [[1n, 980_000n, draft.amounts[2]], [980_000n, 980_000n, 10n ** 12n]]) {
        await expect(run(encode({ amounts }))).to.be.revertedWithCustomError(holder, 'SaleFailed');
      }
      await expect(run(encode({ amounts: [cap, 980_000n, draft.amounts[2]] })))
        .to.be.revertedWithCustomError(preview, 'PurchaseFailed');
      await pool.setLiquidity(0);
      await expect(run(encode())).to.be.revertedWithCustomError(preview, 'PurchaseFailed');
    });
  });

  describe('Local strategy V6 preview', function () {
    const weights = [4000, 1000, 5000, 0, 0];
    const cap = 5_000_000n;
    let saved, strategy, preview, leaf, draft, pool;
    const encode = (changes = {}, allocation = weights) =>
      strategy.interface.encodeFunctionData('createPortfolio', [{ ...draft, ...changes }, allocation]);
    const run = data => preview.connect(ethers.provider).simulate.staticCall(data, { from: zero });

    beforeEach(async function () {
      saved = await network.provider.send('evm_snapshot');
      pool = await registerPosition('v3');
      await routes.registerRoute(token.target, issuers.v3, path, 0, deadline);
      const [, , , operator, guardian] = await ethers.getSigners();
      const savings = await deploy('AvantisStrategyFixture', usdc);
      strategy = await deploy('FusionStrategyFactory', usdc, routes.target, treasury.address, operator.address,
        guardian.address, savings.target, 1_000_000, cap);
      preview = await deploy('LocalStrategyVaultPreview', strategy.target);
      await quote.approve(preview.target, cap * 2n);
      const seed = { name: 'Leaf', symbol: 'LEAF', metadataURI: '', salt: ethers.id('v6-leaf'),
        assets: [leafStock.address], amounts: [1_960_000], maxQuote: cap, deadline,
        fees: { ...fees, accumulationBps: weights[0] } };
      await quote.approve(strategy.target, cap);
      await strategy.createPortfolio(seed, weights);
      leaf = await ethers.getContractAt('FusionStrategyVault', await strategy.predictVault(verifier.address, seed.salt));
      draft = { ...seed, name: 'Parent', symbol: 'MIX', salt: ethers.id('v6-parent'),
        assets: [stock.address, token.target, leaf.target], amounts: [980_000n, 980_000n, 98n * 10n ** 16n] };
    });
    afterEach(async function () { await network.provider.send('evm_revert', [saved]); });

    it('executes the exact three-leg call and second holder round trip without writing to the chain', async function () {
      const allocator = await ethers.getContractAt('FusionFeeAllocator', await leaf.allocator());
      expect(await preview.executionVersion()).to.equal(6n);
      expect(await preview.factory()).to.equal(strategy.target);
      expect(await preview.funder()).to.equal(verifier.address);
      expect(await preview.routeConfigHash()).to.equal(await allocator.routeConfigHash());
      expect(await preview.routeConfigHash()).to.equal(routeHash(await strategy.routeConfig()));
      const predicted = await strategy.predictVault(preview.target, draft.salt);
      const snapshot = async () => [
        await ethers.provider.getBlockNumber(), await quote.balanceOf(verifier.address),
        await quote.allowance(verifier.address, preview.target), await quote.balanceOf(preview.target),
        await leaf.totalSupply(), await leaf.cashBalance(), await leaf.collateralBalance(leafStock.address),
        await allocator.idle(0), await stockToken.balanceOf(stock.pool), await token.balanceOf(router),
      ];
      const before = await snapshot();
      const data = encode();
      const result = await run(data);
      expect(result.target).to.equal(strategy.target);
      expect(result.creationHash).to.equal(ethers.keccak256(data));
      // Half the leaf supply costs half its backing plus half its cash, grossed up for its deposit fee.
      const principal = 1_960_000n + (986_000n * 100n + 97n) / 98n;
      expect(result.shares).to.equal(principal * 10n ** 12n);
      expect(result.spent).to.equal((principal * 100n + 97n) / 98n);
      expect(result.deposited).to.be.greaterThan(result.spent / 2n).and.at.most(cap);
      expect(result.received).to.be.greaterThan(0n).and.lessThan(result.deposited);
      const gas = await simulateCreation(ethers.provider, preview.connect(ethers.provider), strategy, data);
      expect(gas.previewGas).to.be.greaterThan(gas.creationGas + gas.buyGas + gas.sellGas);
      // Changing a valid split without changing the basket must invalidate the reviewed hash.
      const swapped = encode({}, [4000, 2000, 4000, 0, 0]);
      expect((await run(swapped)).creationHash).to.equal(ethers.keccak256(swapped)).and.not.equal(result.creationHash);
      expect(await strategy.isVault(predicted)).to.equal(false);
      expect(await ethers.provider.getCode(predicted)).to.equal('0x');
      expect(await snapshot()).to.deep.equal(before);
    });

    it('checks the compiled preview code, factory, funder, route hash and allowance on restart', async function () {
      const compiled = await require('hardhat').artifacts.readArtifact('LocalStrategyVaultPreview');
      const deployment = { preview: preview.target, contracts: { factory: strategy.target },
        routeConfigHash: await preview.routeConfigHash() };
      const verify = changes => checkPreview(ethers.provider, { ...deployment, ...changes },
        verifier.address, compiled.deployedBytecode);
      await verify({});
      const legacy = await deploy('LocalVaultPreview', factory.target);
      for (const change of [{ preview: zero }, { preview: legacy.target }, { contracts: { factory: factory.target } },
        { routeConfigHash: ethers.ZeroHash }]) await expect(verify(change)).to.be.rejected;
      await quote.approve(preview.target, 0);
      await expect(verify({})).to.be.rejected;
    });

    it('restricts deployment and read-only verification to the disposable browser endpoint', function () {
      const env = { DISPOSABLE_VAULT_FORK: '1', RPC_URL: 'http://127.0.0.1:18546', FUSION_BASE_FORK_FILE: 'pin.json' };
      expect(deploymentMode(env, [])).to.deep.equal({ kind: 'ok', value: 'deploy' });
      expect(deploymentMode(env, ['--verify'])).to.deep.equal({ kind: 'ok', value: 'verify' });
      expect(deploymentMode(env, ['--force']).kind).to.equal('error');
      for (const change of [{ DISPOSABLE_VAULT_FORK: '0' }, { FUSION_BASE_FORK_FILE: '' },
        { RPC_URL: 'http://127.0.0.1:8545' }, { RPC_URL: 'http://127.0.0.1:18545' },
        { RPC_URL: 'https://example.org' }]) {
        expect(deploymentMode({ ...env, ...change }, []).kind).to.equal('error');
      }
    });

    it('rejects a V5 binding, a foreign leaf, noncanonical calls, invalid weights and an unfunded preview', async function () {
      await expect(deploy('LocalStrategyVaultPreview', factory.target)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      const data = encode();
      await expect(preview.simulate(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      await expect(preview.measure(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      for (const invalid of ['0x', '0x00000000' + data.slice(10), data + '00',
        factory.interface.encodeFunctionData('createPortfolio', [draft]), encode({ maxQuote: cap - 1n }),
        encode({}, [4001, 999, 5000, 0, 0]), encode({}, [4000, 999, 5000, 0, 0])]) {
        await expect(run(invalid)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      }
      // Reserved legacy weight slots fail at creation, even with a valid total.
      for (const reserved of [[4000, 1000, 3500, 1500, 0], [4000, 1000, 3500, 0, 1500]]) {
        await expect(run(encode({}, reserved))).to.be.revertedWithCustomError(preview, 'PurchaseFailed');
      }
      await quote.approve(factory.target, cap);
      await factory.createPortfolio({ ...draft, assets: [stock.address], amounts: [980_000] });
      const foreign = await factory.predictVault(verifier.address, draft.salt);
      await expect(run(encode({ assets: [foreign], amounts: [10n ** 17n] })))
        .to.be.revertedWithCustomError(preview, 'PurchaseFailed');
      await quote.approve(preview.target, cap * 2n - 1n);
      await expect(run(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
      await quote.approve(preview.target, cap * 2n);
      await quote.transfer(investor.address, await quote.balanceOf(verifier.address) - cap);
      await expect(run(data)).to.be.revertedWithCustomError(preview, 'InvalidPreview');
    });

    it('rejects missing liquidity, over-budget purchases and a zero direct or child exit leg', async function () {
      const holder = await ethers.getContractFactory('LocalStrategyPreviewHolder');
      for (const amounts of [[1n, 980_000n, draft.amounts[2]], [980_000n, 980_000n, 10n ** 12n]]) {
        await expect(run(encode({ amounts }))).to.be.revertedWithCustomError(holder, 'SaleFailed');
      }
      await expect(run(encode({ amounts: [cap, 980_000n, draft.amounts[2]] })))
        .to.be.revertedWithCustomError(preview, 'PurchaseFailed');
      await pool.setLiquidity(0);
      await expect(run(encode())).to.be.revertedWithCustomError(preview, 'PurchaseFailed');
    });
  });

  it('funds a mixed basket and a two-child parent, enforcing fees, refunds and atomic USDC exits', async function () {
    await registerPosition('v3');
    const draft = {
      name: 'Mixed', symbol: 'MIX', metadataURI: '', salt: ethers.id('mixed'),
      assets: [stock.address, token.target], amounts: [980_000, 980_000],
      maxQuote: 5_000_000, deadline, fees,
    };
    const predicted = await factory.predictVault(verifier.address, draft.salt);
    const before = await quote.balanceOf(verifier.address);
    await quote.approve(factory.target, draft.maxQuote);
    await expect(factory.createPortfolio(draft)).to.be.reverted;
    expect(await factory.isVault(predicted)).to.equal(false);
    await routes.registerRoute(token.target, issuers.v3, path, 0, deadline);
    await expect(factory.createPortfolio({ ...draft, maxQuote: draft.maxQuote + 1 }))
      .to.be.revertedWithCustomError(factory, 'InvalidCreation');
    await swaps.setShortOutput(true);
    await expect(factory.createPortfolio(draft)).to.be.reverted;
    expect(await stockToken.balanceOf(predicted)).to.equal(0);
    expect(await factory.isVault(predicted)).to.equal(false);
    expect(await quote.balanceOf(verifier.address)).to.equal(before);
    await swaps.setShortOutput(false);
    await expect(factory.createPortfolio(draft)).to.emit(factory, 'PortfolioCreated')
      .withArgs(verifier.address, predicted, predicted, 196n * 10n ** 16n, 2_000_000);
    const mixed = await ethers.getContractAt('ClankerVault', predicted);
    expect(before - await quote.balanceOf(verifier.address)).to.equal(2_000_000);
    const escrow = await ethers.getContractAt('VaultFeeEscrow', await mixed.feeEscrow());
    expect(await escrow.owed(treasury.address, usdc)).to.equal(10_000);
    expect(await escrow.owed(verifier.address, usdc)).to.equal(9_000);
    expect(await mixed.cashBalance()).to.equal(21_000);
    for (const asset of [stockToken, token]) {
      expect(await asset.balanceOf(predicted)).to.equal(980_000);
      expect(await mixed.collateralBalance(asset.target)).to.equal(980_000);
    }

    async function roundTrip(vault) {
      const shares = await vault.totalSupply();
      const holder = vault.connect(investor);
      const start = await quote.balanceOf(investor.address);
      await quote.connect(investor).approve(vault.target, draft.maxQuote);
      const cost = await holder.depositQuote.staticCall(shares, draft.maxQuote, deadline);
      await holder.depositQuote(shares, draft.maxQuote, deadline);
      expect(start - await quote.balanceOf(investor.address)).to.equal(cost);
      expect(cost).to.be.lessThan(draft.maxQuote);
      const sale = await holder.redeemQuote.staticCall(shares, 1, deadline);
      await swaps.setShortOutput(true);
      await expect(holder.redeemQuote(shares, sale, deadline)).to.be.reverted;
      expect(await holder.balanceOf(investor.address)).to.equal(shares);
      await swaps.setShortOutput(false);
      await holder.redeemQuote(shares, sale, deadline);
      expect(await quote.balanceOf(investor.address)).to.equal(start - cost + sale);
      expect(await holder.balanceOf(investor.address)).to.equal(0);
      expect(await token.balanceOf(investor.address)).to.equal(0);
      expect(await stockToken.balanceOf(investor.address)).to.equal(0);
      expect(await quote.allowance(vault.target, routes.target)).to.equal(0);
      expect(await token.allowance(vault.target, routes.target)).to.equal(0);
      for (const target of [routes.target, market.target, router]) expect(await wrapped.balanceOf(target)).to.equal(0);
    }
    await roundTrip(mixed);
    async function launch(name, assets, amounts) {
      const salt = ethers.id(name);
      await quote.approve(factory.target, draft.maxQuote);
      await factory.createPortfolio({ ...draft, name, salt, assets, amounts });
      return ethers.getContractAt('ClankerVault', await factory.predictVault(verifier.address, salt));
    }
    const second = await launch('Second', [token.target], [980_000]);
    const preview = await deploy('LocalVaultPreview', factory.target);
    await quote.approve(preview.target, 10_000_000);
    const nested = factory.interface.encodeFunctionData('createPortfolio', [{
      ...draft, salt: ethers.id('preview-parent'), assets: [mixed.target, second.target], amounts: [10n ** 18n, 10n ** 18n],
    }]);
    const supply = await mixed.totalSupply();
    const result = await preview.connect(ethers.provider).simulate.staticCall(nested, { from: zero });
    expect(result.received).to.be.greaterThan(0);
    expect(await mixed.totalSupply()).to.equal(supply);
    const parent = await launch('Combined', [mixed.target, second.target], [10n ** 18n, 10n ** 18n]);
    expect(await parent.executionLegCount()).to.equal(3);
    expect(await parent.nestingDepth()).to.equal(1);
    await roundTrip(parent);
    await expect(launch('Too deep', [parent.target], [10n ** 18n])).to.be.revertedWithCustomError(parent, 'InvalidConfiguration');
    for (const child of [mixed, second]) {
      expect(await quote.allowance(parent.target, child.target)).to.equal(0);
      expect(await child.balanceOf(parent.target)).to.equal(10n ** 18n);
    }
  });
});
