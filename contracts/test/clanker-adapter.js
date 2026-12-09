const { expect } = require('chai');
const { ethers, network } = require('hardhat');

const coder = ethers.AbiCoder.defaultAbiCoder();
const optionType = 'tuple(uint8 version,uint32 buyTaxRate,uint32 sellTaxRate,uint32 dividendAllocationShare,uint256 minimumDividendHolding,uint64 expectedConfigVersion,uint64 expectedQuoteRevision,int24 expectedStartTick,bool antiSnipeEnabled,bool metadataEditable)';
const E = ethers.parseEther;
const saltCache = new Map();

// Fusion first binds the user salt to its unique vault; native then scopes by adapter.
function mineSalt(adapter, vault, deployer, initHash) {
  const key = `${adapter}/${vault}/${deployer}/${initHash}`;
  if (saltCache.has(key)) return saltCache.get(key);
  const scopePrefix = ethers.zeroPadValue(adapter, 32).slice(2);
  const vaultPrefix = ethers.zeroPadValue(vault, 32).slice(2);
  for (let i = 0n; ; i++) {
    const salt = ethers.toBeHex(i, 32);
    const creatorSalt = ethers.keccak256(`0x${vaultPrefix}${salt.slice(2)}`);
    const scope = ethers.keccak256(`0x${scopePrefix}${creatorSalt.slice(2)}`);
    const digest = ethers.keccak256(ethers.concat(['0xff', deployer, scope, initHash]));
    if (digest.endsWith('cccc')) {
      const answer = { salt, token: ethers.getAddress(`0x${digest.slice(-40)}`) };
      saltCache.set(key, answer);
      return answer;
    }
  }
}

describe('FusionClankerAdapter — pinned v5 interface and accounting', function () {
  let caller, outsider, quote, manager, escrow, hook, buy, native, adapter, vault;
  let snapshot, deadline;

  async function deploy(name, ...args) {
    const contract = await (await ethers.getContractFactory(name)).deploy(...args);
    await contract.waitForDeployment();
    return contract;
  }

  before(async function () {
    [caller, outsider] = await ethers.getSigners();
    quote = await deploy('ClankerQuoteMock');
    manager = await deploy('ClankerManagerMock');
    escrow = await deploy('ClankerFeeEscrowMock', manager.target);
    hook = await deploy('ClankerHookMock', manager.target, escrow.target);
    buy = await deploy('ClankerBuyAdapterMock', manager.target, hook.target);
    native = await deploy('ClankerNativeFactoryMock', manager.target, hook.target, buy.target, quote.target);
    await hook.wire(native.target, buy.target);
    await escrow.setHook(hook.target);
    await buy.setFactory(native.target);
    adapter = await deploy('FusionClankerAdapter', native.target, buy.target);
    vault = await deploy('ClankerVaultMock', caller.address, adapter.target);
    await quote.mint(caller.address, 100_000_000_000n);
    await quote.approve(adapter.target, ethers.MaxUint256);
    deadline = BigInt((await ethers.provider.getBlock('latest')).timestamp) + 10_000n;
    snapshot = await network.provider.send('evm_snapshot');
  });

  beforeEach(async function () {
    await network.provider.send('evm_revert', [snapshot]);
    snapshot = await network.provider.send('evm_snapshot');
  });

  async function config(changes = {}, optionChanges = {}) {
    const options = {
      version: 1, buyTaxRate: 2_000_000, sellTaxRate: 3_000_000,
      dividendAllocationShare: 0, minimumDividendHolding: 0,
      expectedConfigVersion: 1, expectedQuoteRevision: 1, expectedStartTick: -200_000,
      antiSnipeEnabled: false, metadataEditable: false, ...optionChanges
    };
    const c = {
      name: 'Fusion basket', symbol: 'FUSION', metadataURI: 'ipfs://fusion', salt: ethers.ZeroHash,
      maxSupply: E('1000000'), seedShares: E('200000'), minCreatorShares: E('100000'),
      quoteBudget: 1_000_000_000n, deadline, protocolData: coder.encode([optionType], [options]), ...changes
    };
    const [deployer, hash] = await adapter.tokenAddressInputs(vault.target, quote.target, c);
    const mined = mineSalt(adapter.target, vault.target, deployer, hash);
    c.salt = mined.salt;
    return { c, token: mined.token, options };
  }

  async function launch(c) { return adapter.launch(vault.target, quote.target, c); }

  it('creates the exact native route, buys enough fixed supply, and binds every fee to the vault', async function () {
    const { c, token } = await config();
    const returned = await adapter.launch.staticCall(vault.target, quote.target, c);
    expect(returned.token).to.equal(token);
    expect(returned.pool.hooks).to.equal(hook.target);
    expect(returned.pool.fee).to.equal(0);
    expect(returned.pool.tickSpacing).to.equal(60);
    expect(returned.vestingEscrow).to.equal(ethers.ZeroAddress);
    expect(returned.distributor).to.equal(ethers.ZeroAddress);
    expect(returned.buyFeeBps).to.equal(200); // Inclusive total; do not add protocol fee twice.
    await expect(launch(c)).to.emit(adapter, 'NativeLaunchBound');
    const share = await ethers.getContractAt('ClankerTokenMock', token);
    expect(await share.totalSupply()).to.equal(c.maxSupply);
    expect(await share.balanceOf(vault.target)).to.equal(E('900000'));
    expect(await share.balanceOf(hook.target)).to.equal(E('100000'));
    expect(await share.balanceOf(adapter.target)).to.equal(0);
    expect(await native.lastMinAmountOut()).to.equal(c.maxSupply - c.seedShares + c.minCreatorShares);
    expect(await native.lastCaller()).to.equal(adapter.target);
    expect(await buy.lastFundingCaller()).to.equal(adapter.target);
    expect(await quote.allowance(adapter.target, buy.target)).to.equal(0);
    expect(await quote.balanceOf(adapter.target)).to.equal(0);
    const binding = await adapter.bindings(token);
    expect(binding.vault).to.equal(vault.target);
    expect(binding.quote).to.equal(quote.target);
    const slots = await hook.poolFeeSlots(binding.poolId);
    expect(slots).to.have.length(1);
    expect(slots[0].recipient).to.equal(vault.target);
    expect(slots[0].admin).to.equal(vault.target);
    expect(slots[0].isCreator).to.equal(false);
    expect((await native.creatorRights(token)).currentCreator).to.equal(vault.target);
    expect(await adapter.feeLedger()).to.equal(ethers.ZeroAddress);
  });

  it('refunds only unused task funding, preserves prior donations, and clears exact allowances', async function () {
    const { c } = await config();
    await native.setSpendBps(7_500);
    await quote.mint(adapter.target, 77);
    const before = await quote.balanceOf(caller.address);
    await launch(c);
    expect(before - await quote.balanceOf(caller.address)).to.equal(c.quoteBudget * 3n / 4n);
    expect(await quote.balanceOf(adapter.target)).to.equal(77);
    expect(await quote.allowance(adapter.target, buy.target)).to.equal(0);
  });

  it('rejects a native implementation that delivers insufficient inventory despite reporting success', async function () {
    const { c, token } = await config();
    await native.setMode(9);
    await native.setAcquired(E('899999'));
    const before = await quote.balanceOf(caller.address);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'InsufficientInventory')
      .withArgs(E('900000'), E('899999'));
    expect(await ethers.provider.getCode(token)).to.equal('0x');
    expect(await quote.balanceOf(caller.address)).to.equal(before);
    expect(await quote.allowance(adapter.target, buy.target)).to.equal(0);
  });

  for (const [mode, reason] of [[1, 'returned token'], [2, 'returned pool id'], [4, 'fixed supply'],
    [5, 'fee recipient'], [7, 'fee slot admin'], [8, 'registry provenance'], [10, 'configured tax']]) {
    it(`atomically rejects a malicious ${reason}`, async function () {
      await native.setMode(mode);
      const { c, token } = await config();
      const before = await quote.balanceOf(caller.address);
      await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'InvalidNativeResult');
      expect(await ethers.provider.getCode(token)).to.equal('0x');
      expect(await quote.balanceOf(caller.address)).to.equal(before);
    });
  }

  it('requires reported output to equal actual received tokens', async function () {
    const { c } = await config();
    await native.setMode(3);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'BalanceMismatch');
  });

  it('fails closed after either a config version or an independently tracked quote revision changes', async function () {
    const { c } = await config();
    await native.setConfigVersion(2);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'StaleNativeConfiguration');
    await native.setConfigVersion(1);
    await native.setQuoteRevision(quote.target, 2);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'StaleNativeConfiguration');
    await native.setQuoteRevision(quote.target, 1);
    await native.setQuoteTick(quote.target, -199_999);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'StaleNativeConfiguration');
  });

  it('fails closed if the official factory changes its launch-buy adapter', async function () {
    const { c } = await config();
    await native.setBuyAdapter(outsider.address);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'StaleNativeConfiguration');
  });

  it('accepts only the bound factory before funding and prevents repeat launch', async function () {
    const { c } = await config();
    await expect(adapter.connect(outsider).launch(vault.target, quote.target, c))
      .to.be.revertedWithCustomError(adapter, 'UnauthorizedVault');
    await vault.setFunded(true);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'UnauthorizedVault');
    await vault.setFunded(false);
    await launch(c);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'UnauthorizedVault');
  });

  it('rejects arbitrary SDK calldata, unversioned options and rates outside the live policy', async function () {
    const { c } = await config();
    await expect(launch({ ...c, protocolData: '0x12345678' })).to.be.revertedWithCustomError(adapter, 'UnsupportedOptions');
    const unsupported = coder.encode([optionType], [{
      version: 2, buyTaxRate: 2_000_000, sellTaxRate: 3_000_000, dividendAllocationShare: 0,
      minimumDividendHolding: 0, expectedConfigVersion: 1, expectedQuoteRevision: 1,
      expectedStartTick: -200_000, antiSnipeEnabled: false, metadataEditable: false
    }]);
    await expect(launch({ ...c, protocolData: unsupported })).to.be.revertedWithCustomError(adapter, 'UnsupportedOptions');
    const { c: badRate } = await config({}, { buyTaxRate: 10_000_001 });
    await expect(launch(badRate)).to.be.revertedWithCustomError(adapter, 'UnsupportedOptions');
  });

  it('rejects a quote transfer that silently taxes the funding amount', async function () {
    const { c } = await config();
    await quote.setTransferFee(true);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'BalanceMismatch');
  });

  it('rejects allocating all native revenue away from the Fusion vault', async function () {
    const { c, options } = await config();
    const allDividends = coder.encode([optionType], [{ ...options,
      dividendAllocationShare: 100_000_000, minimumDividendHolding: E('1') }]);
    await expect(launch({ ...c, protocolData: allDividends }))
      .to.be.revertedWithCustomError(adapter, 'UnsupportedOptions');
  });

  it('gives a copied user salt a different native namespace for another vault', async function () {
    const { c, token } = await config();
    const otherVault = await deploy('ClankerVaultMock', outsider.address, adapter.target);
    const otherPrediction = await adapter.predictToken(otherVault.target, quote.target, c);
    expect(otherPrediction).not.to.equal(token);
    await launch(c);
    expect(await native.isLaunchToken(token)).to.equal(true);
    expect(await ethers.provider.getCode(otherPrediction)).to.equal('0x');
  });

  it('forwards exactly the native launch fee separately from ERC20 quote funding', async function () {
    const { c } = await config();
    const fee = E('0.001');
    await native.setNativeLaunchFee(fee);
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'InvalidConfiguration');
    await expect(adapter.launch(vault.target, quote.target, c, { value: fee + 1n }))
      .to.be.revertedWithCustomError(adapter, 'InvalidConfiguration');
    await adapter.launch(vault.target, quote.target, c, { value: fee });
    expect(await ethers.provider.getBalance(native.target)).to.equal(fee);
    expect(await ethers.provider.getBalance(adapter.target)).to.equal(0);
  });

  it('claims the exact official escrow balance permissionlessly to its bound vault only', async function () {
    const { c, token } = await config();
    await launch(c);
    await quote.mint(escrow.target, 123_456);
    await escrow.credit(vault.target, quote.target, 123_456);
    expect(await adapter.pendingRevenue(token, quote.target, vault.target)).to.equal(123_456);
    const before = await quote.balanceOf(vault.target);
    await adapter.connect(outsider).claimRevenue(token, quote.target, vault.target);
    expect(await quote.balanceOf(vault.target)).to.equal(before + 123_456n);
    expect(await quote.balanceOf(outsider.address)).to.equal(0);
    expect(await adapter.pendingRevenue(token, quote.target, vault.target)).to.equal(0);
    await adapter.claimRevenue(token, quote.target, vault.target); // Native zero claims revert, wrapper skips.
    expect(await escrow.claims()).to.equal(1);
    await expect(adapter.claimRevenue(token, quote.target, outsider.address)).to.be.revertedWithCustomError(adapter, 'InvalidBinding');
    await expect(adapter.pendingRevenue(token, outsider.address, vault.target)).to.be.revertedWithCustomError(adapter, 'InvalidBinding');
  });

  it('supports holder dividends only with canonical quote, tracker and mandatory PoolManager exclusion', async function () {
    const { c, token } = await config({}, { dividendAllocationShare: 40_000_000, minimumDividendHolding: E('1') });
    await launch(c);
    const share = await ethers.getContractAt('ClankerTokenMock', token);
    const tracker = await ethers.getContractAt('ClankerDividendMock', await share.dividend());
    expect(await share.dividendsEnabled()).to.equal(true);
    expect(await tracker.owner()).to.equal(native.target);
    expect(await tracker.taxToken()).to.equal(token);
    expect(await tracker.quoteToken()).to.equal(quote.target);
    expect(await tracker.mandatoryExclusion(manager.target)).to.equal(true);
    const pc = await hook.poolConfig((await adapter.bindings(token)).poolId);
    expect(pc.taxConfiguration.creatorAllocationShare).to.equal(60_000_000);
    expect(pc.taxConfiguration.burnAllocationShare).to.equal(0);
    expect(pc.taxConfiguration.integratorAllocationShare).to.equal(0);
  });

  it('rejects a dividend tracker that would count unissued PoolManager inventory as eligible holders', async function () {
    await native.setMode(6);
    const { c, token } = await config({}, { dividendAllocationShare: 40_000_000, minimumDividendHolding: E('1') });
    await expect(launch(c)).to.be.revertedWithCustomError(adapter, 'InvalidNativeResult');
    expect(await ethers.provider.getCode(token)).to.equal('0x');
  });

  it('rounds the inclusive ordinary buy fee upward to whole basis points', async function () {
    const { c } = await config({}, { buyTaxRate: 2_000_001 });
    const returned = await adapter.launch.staticCall(vault.target, quote.target, c);
    expect(returned.buyFeeBps).to.equal(201);
  });
});
