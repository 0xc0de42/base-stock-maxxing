const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const managerArtifact = require("@uniswap/v4-core/out/PoolManager.sol/PoolManager.json");
const v3FactoryArtifact = require("./fixtures/UniswapV3Factory.json");
const v3PoolArtifact = require("./fixtures/UniswapV3Pool.json");

const E = 10n ** 18n;
const Q96 = 1n << 96n;
const SCALE = 10n ** 36n;
const ZERO = ethers.ZeroAddress;

async function deploy(name, args = []) {
  const c = await (await ethers.getContractFactory(name)).deploy(...args);
  await c.waitForDeployment();
  return c;
}
async function deadline() { return BigInt((await ethers.provider.getBlock("latest")).timestamp + 300); }
async function advance(seconds) {
  await network.provider.send("evm_increaseTime", [seconds]);
  await network.provider.send("evm_mine");
}
function key(a, b, hook = ZERO) {
  const [currency0, currency1] = [a, b].sort((x, y) => BigInt(x) < BigInt(y) ? -1 : 1);
  return { currency0, currency1, fee: 3000, tickSpacing: 60, hooks: hook };
}
async function baseFixture() {
  const [owner, other] = await ethers.getSigners();
  const manager = await new ethers.ContractFactory(managerArtifact.abi, managerArtifact.bytecode.object, owner).deploy(owner.address);
  await manager.waitForDeployment();
  const harness = await deploy("ExecutionLiquidityHarness", [manager.target]);
  const tokens = [];
  for (let i = 0; i < 4; ++i) {
    const token = await deploy("ExecutionTestToken", [`T${i}`, 18]);
    await token.mint(owner.address, 10n ** 40n);
    await token.approve(harness.target, ethers.MaxUint256);
    tokens.push(token);
  }
  return { owner, other, manager, harness, tokens };
}
async function v4Fixture(hook = ZERO) {
  const f = await baseFixture();
  const executor = await deploy("V4Executor", [f.manager.target, hook === ZERO ? [] : [hook]]);
  for (const t of f.tokens) await t.approve(executor.target, ethers.MaxUint256);
  const pools = [];
  for (let i = 0; i < 3; ++i) {
    const k = key(f.tokens[i].target, f.tokens[i + 1].target, hook);
    await f.manager.initialize(k, Q96);
    await f.harness.provideV4(k, 10n ** 24n);
    pools.push(k);
  }
  return { ...f, executor, pools };
}

describe("V4Executor with official Uniswap PoolManager bytecode", function () {
  for (const hops of [1, 2, 3]) {
    it(`settles ${hops}-hop exact input without executor/intermediate custody`, async function () {
      const f = await v4Fixture();
      const route = f.pools.slice(0, hops);
      const input = f.tokens[0]; const output = f.tokens[hops];
      const beforeIn = await input.balanceOf(f.owner.address);
      const beforeOut = await output.balanceOf(f.other.address);
      const expected = await f.executor.exactInput.staticCall(route, input.target, output.target, E, 1n, f.other.address, await deadline());
      await f.executor.exactInput(route, input.target, output.target, E, expected, f.other.address, await deadline());
      expect(beforeIn - await input.balanceOf(f.owner.address)).to.equal(E);
      expect(await output.balanceOf(f.other.address) - beforeOut).to.equal(expected);
      for (const t of f.tokens) {
        expect(await t.balanceOf(f.executor.target)).to.equal(0n);
        expect(await t.allowance(f.executor.target, f.manager.target)).to.equal(0n);
      }
    });
    it(`runs ${hops}-hop exact output backwards and charges only actual input`, async function () {
      const f = await v4Fixture();
      const route = f.pools.slice(0, hops);
      const input = f.tokens[0]; const output = f.tokens[hops];
      const expected = await f.executor.exactOutput.staticCall(route, input.target, output.target, E, 2n * E, f.owner.address, await deadline());
      const beforeIn = await input.balanceOf(f.owner.address);
      const beforeOut = await output.balanceOf(f.owner.address);
      await f.executor.exactOutput(route, input.target, output.target, E, expected, f.owner.address, await deadline());
      expect(beforeIn - await input.balanceOf(f.owner.address)).to.equal(expected);
      expect(await output.balanceOf(f.owner.address) - beforeOut).to.equal(E);
      expect(await input.balanceOf(f.executor.target)).to.equal(0n);
    });
  }

  it("nets native ETH inside one unlock for exact-output purchases and exact-input sales", async function () {
    const { executor, manager, harness, owner, tokens: [quote, asset] } = await v4Fixture();
    const buy = [{ ...key(ZERO, quote.target), fee: 500, tickSpacing: 10 }, key(ZERO, asset.target)];
    await network.provider.send("hardhat_setBalance", [harness.target, ethers.toQuantity(100n * E)]);
    for (const pool of buy) {
      await manager.initialize(pool, Q96);
      await harness.provideV4(pool, 1000n * E);
    }
    const managerEth = await ethers.provider.getBalance(manager.target);
    const quoteBefore = await quote.balanceOf(owner.address);
    const assetBefore = await asset.balanceOf(owner.address);
    const expiry = await deadline();
    const cost = await executor.exactOutput.staticCall(buy, quote.target, asset.target, E, 2n * E, owner.address, expiry);
    await expect(executor.exactOutput(buy, quote.target, asset.target, E, cost - 1n, owner.address, expiry))
      .to.be.revertedWithCustomError(executor, "Slippage");
    await executor.exactOutput(buy, quote.target, asset.target, E, cost, owner.address, expiry);
    expect(await quote.balanceOf(owner.address)).to.equal(quoteBefore - cost);
    expect(await asset.balanceOf(owner.address)).to.equal(assetBefore + E);
    expect(await ethers.provider.getBalance(manager.target)).to.equal(managerEth);
    expect(await ethers.provider.getBalance(executor.target)).to.equal(0n);

    const sell = [...buy].reverse();
    const proceeds = await executor.exactInput.staticCall(sell, asset.target, quote.target, E, 1n, owner.address, expiry);
    await expect(executor.exactInput(sell, asset.target, quote.target, E, proceeds + 1n, owner.address, expiry))
      .to.be.revertedWithCustomError(executor, "Slippage");
    await executor.exactInput(sell, asset.target, quote.target, E, proceeds, owner.address, expiry);
    expect(await quote.balanceOf(owner.address)).to.equal(quoteBefore - cost + proceeds);
    expect(await asset.balanceOf(owner.address)).to.equal(assetBefore);
    expect(await ethers.provider.getBalance(manager.target)).to.equal(managerEth);
    expect(await ethers.provider.getBalance(executor.target)).to.equal(0n);
  });

  it("rejects native endpoints, cycles, unsorted keys and non-contract intermediate tokens", async function () {
    const { executor, tokens: [a, b], other } = await v4Fixture();
    const first = key(a.target, ZERO);
    const last = key(b.target, ZERO);
    for (const [route, input, output] of [
      [[], ZERO, ZERO],
      [[first], ZERO, a.target],
      [[last], b.target, ZERO],
      [[first, first, key(a.target, b.target)], a.target, b.target],
      [[{ ...first, currency0: a.target, currency1: ZERO }, last], a.target, b.target],
      [[key(a.target, other.address), key(other.address, ZERO), last], a.target, b.target],
    ]) {
      await expect(executor.validateRoute(route, input, output)).to.be.revertedWithCustomError(executor, "InvalidRoute");
    }
  });

  it("rejects unauthorized callbacks, stale requests, malformed routes and unreviewed hooks", async function () {
    const f = await v4Fixture();
    const [a, b, c] = f.tokens;
    await expect(f.executor.unlockCallback("0x")).to.be.revertedWithCustomError(f.executor, "UnauthorizedCallback");
    await f.executor.validateRoute([], a.target, a.target);
    for (const route of [[], [f.pools[0], f.pools[0]], [f.pools[1]], [...f.pools, f.pools[0]]]) {
      await expect(f.executor.validateRoute(route, a.target, b.target)).to.be.revertedWithCustomError(f.executor, "InvalidRoute");
    }
    await expect(f.executor.validateRoute([{ ...f.pools[0], hooks: f.harness.target }], a.target, b.target))
      .to.be.revertedWithCustomError(f.executor, "InvalidRoute");
    await expect(f.executor.validateRoute([{ ...f.pools[0], currency0: ZERO }], a.target, b.target))
      .to.be.revertedWithCustomError(f.executor, "InvalidRoute");
    await expect(f.executor.exactInput([f.pools[0]], a.target, b.target, E, 1n, f.owner.address, 1))
      .to.be.revertedWithCustomError(f.executor, "InvalidExecution");
    await expect(f.executor.exactInput([f.pools[0]], a.target, b.target, E, 1n, f.manager.target, await deadline()))
      .to.be.revertedWithCustomError(f.executor, "InvalidExecution");
    await expect(f.executor.validateRoute([f.pools[0]], a.target, c.target)).to.be.revertedWithCustomError(f.executor, "InvalidRoute");
  });

  it("reverts slippage and transfer-tax failures atomically", async function () {
    const f = await v4Fixture(); const [a, b] = f.tokens; const route = [f.pools[0]];
    const before = [await a.balanceOf(f.owner.address), await b.balanceOf(f.owner.address), await a.balanceOf(f.manager.target)];
    await expect(f.executor.exactInput(route, a.target, b.target, E, 2n * E, f.owner.address, await deadline()))
      .to.be.revertedWithCustomError(f.executor, "Slippage");
    await expect(f.executor.exactOutput(route, a.target, b.target, E, E / 2n, f.owner.address, await deadline()))
      .to.be.revertedWithCustomError(f.executor, "Slippage");
    await a.setTransferFee(100);
    await expect(f.executor.exactInput(route, a.target, b.target, E, 1n, f.owner.address, await deadline())).to.be.reverted;
    await a.setTransferFee(0); await b.setTransferFee(100);
    await expect(f.executor.exactInput(route, a.target, b.target, E, 1n, f.owner.address, await deadline()))
      .to.be.revertedWithCustomError(f.executor, "BalanceMismatch");
    expect([await a.balanceOf(f.owner.address), await b.balanceOf(f.owner.address), await a.balanceOf(f.manager.target)]).to.deep.equal(before);
  });

  it("blocks reentrant token callbacks while still completing the funded swap", async function () {
    const f = await v4Fixture(); const [a, b] = f.tokens;
    const data = f.executor.interface.encodeFunctionData("exactInput", [[f.pools[0]], a.target, b.target, E, 1n, f.owner.address, await deadline()]);
    await a.setReentry(f.executor.target, data);
    await f.executor.exactInput([f.pools[0]], a.target, b.target, E, 1n, f.owner.address, await deadline());
    expect(await a.lastReentryError()).to.equal(ethers.id("ReentrancyGuardReentrantCall()").slice(0, 10));
  });

  it("accounts for an allowed official delta-returning fee hook in both swap modes", async function () {
    const f = await baseFixture();
    const implementation = await deploy("ExecutionFeeHook", [f.manager.target]);
    // afterSwap and afterSwapReturnsDelta, and no other permission bits.
    const hook = "0x0000000000000000000000000000000000010044";
    await network.provider.send("hardhat_setCode", [hook, await ethers.provider.getCode(implementation.target)]);
    const executor = await deploy("V4Executor", [f.manager.target, [hook]]);
    const [a, b] = f.tokens;
    for (const t of [a, b]) await t.approve(executor.target, ethers.MaxUint256);
    const pool = key(a.target, b.target, hook);
    await f.manager.initialize(pool, Q96);
    await f.harness.provideV4(pool, 10n ** 24n);
    const amountOut = await executor.exactInput.staticCall([pool], a.target, b.target, E, 1n, f.owner.address, await deadline());
    await executor.exactInput([pool], a.target, b.target, E, amountOut, f.owner.address, await deadline());
    expect(await b.balanceOf(hook)).to.be.greaterThan(0n);
    const input = await executor.exactOutput.staticCall([pool], a.target, b.target, E, 2n * E, f.owner.address, await deadline());
    const before = await b.balanceOf(f.owner.address);
    await executor.exactOutput([pool], a.target, b.target, E, input, f.owner.address, await deadline());
    expect(await b.balanceOf(f.owner.address) - before).to.equal(E);
    expect(await a.balanceOf(hook)).to.be.greaterThan(0n);
  });

  it("keeps ERC6909 inventory isolated while real pools trade the same tokens", async function () {
    const f = await v4Fixture(); const [a, b] = f.tokens;
    const inventory = await deploy("FusionInventory", [f.manager.target]);
    await a.approve(inventory.target, 10n * E);
    await inventory.deposit(a.target, 10n * E);
    expect(await f.manager.balanceOf(inventory.target, BigInt(a.target))).to.equal(10n * E);
    await f.executor.exactInput([f.pools[0]], a.target, b.target, E, 1n, f.owner.address, await deadline());
    expect(await inventory.balanceOf(a.target, f.owner.address)).to.equal(10n * E);
    const before = await a.balanceOf(f.other.address);
    await inventory.withdraw(a.target, 10n * E, f.other.address);
    expect(await a.balanceOf(f.other.address) - before).to.equal(10n * E);
    expect(await f.manager.balanceOf(inventory.target, BigInt(a.target))).to.equal(0n);
    await expect(inventory.connect(f.other).withdraw(a.target, 1n, f.other.address)).to.be.reverted;
  });
});

async function v3Fixture({ mature = true, cheap = false } = {}) {
  const f = await baseFixture();
  const asset = f.tokens[0];
  const quote = cheap ? await deploy("ExecutionTestToken", ["USDC", 6]) : f.tokens[1];
  if (cheap) { await quote.mint(f.owner.address, 10n ** 40n); await quote.approve(f.harness.target, ethers.MaxUint256); }
  const factory = await new ethers.ContractFactory(v3FactoryArtifact.abi, v3FactoryArtifact.bytecode, f.owner).deploy();
  await factory.waitForDeployment();
  await factory.createPool(asset.target, quote.target, 3000);
  const pool = new ethers.Contract(await factory.getPool(asset.target, quote.target, 3000), v3PoolArtifact.abi, f.owner);
  const assetIs0 = BigInt(asset.target) < BigInt(quote.target);
  const tick = cheap ? (assetIs0 ? -483567 : 483567) : 0;
  const sqrt = await f.harness.sqrtAtTick(tick);
  await pool.initialize(sqrt);
  await pool.increaseObservationCardinalityNext(8);
  const liquidity = cheap ? 10n ** 18n : 10n ** 24n;
  await f.harness.provideV3(pool.target, liquidity);
  if (mature) {
    await advance(1801);
    await f.harness.provideV3(pool.target, 1n);
  }
  const guard = await deploy("V3TwapGuard", [factory.target, 3000]);
  return { ...f, asset, quote, factory, pool, guard, liquidity, sqrt, assetIs0 };
}

describe("V3TwapGuard with official Uniswap v3 factory/pool bytecode", function () {
  it("consults an actual30-minute oracle in either asset orientation with conservative liquidity", async function () {
    const f = await v3Fixture();
    for (const [asset, quote] of [[f.asset, f.quote], [f.quote, f.asset]]) {
      const [high, cap] = await f.guard.bounds(asset.target, quote.target);
      expect(high).to.equal(SCALE * 102n / 100n);
      expect(cap).to.be.closeTo(f.liquidity / 100n, 2n);
    }
  });

  it("rejects absent, immature, stale, and illiquid reference pools", async function () {
    const f = await v3Fixture({ mature: false });
    await expect(f.guard.bounds(f.asset.target, f.quote.target)).to.be.revertedWithCustomError(f.guard, "PriceUnavailable");
    await expect(f.guard.bounds(f.asset.target, f.tokens[3].target)).to.be.revertedWithCustomError(f.guard, "PriceUnavailable");
    await advance(1801); await f.harness.provideV3(f.pool.target, 1n);
    await f.guard.bounds(f.asset.target, f.quote.target);
    await advance(3601);
    await expect(f.guard.bounds(f.asset.target, f.quote.target)).to.be.revertedWithCustomError(f.guard, "PriceUnavailable");
    await f.harness.burnV3(f.pool.target, f.liquidity + 1n);
    await expect(f.guard.bounds(f.asset.target, f.quote.target)).to.be.revertedWithCustomError(f.guard, "PriceUnavailable");
  });

  it("rejects a material spot-price manipulation instead of trusting the latest trade", async function () {
    const f = await v3Fixture();
    await f.harness.swapV3(f.pool.target, true, f.liquidity / 10n);
    await expect(f.guard.bounds(f.asset.target, f.quote.target)).to.be.revertedWithCustomError(f.guard, "PriceDeviation");
  });

  it("does not let a flash liquidity increase inflate the reference trade-size cap", async function () {
    const f = await v3Fixture();
    const [, before] = await f.guard.bounds(f.asset.target, f.quote.target);
    await f.harness.provideV3(f.pool.target, f.liquidity * 100n);
    const [, after] = await f.guard.bounds(f.asset.target, f.quote.target);
    expect(after).to.be.lessThan(before * 102n / 100n);
    await f.harness.burnV3(f.pool.target, f.liquidity * 100n + f.liquidity / 2n);
    const [, reduced] = await f.guard.bounds(f.asset.target, f.quote.target);
    expect(reduced).to.be.lessThan(before * 51n / 100n);
  });

  it("retains precision for cheap18-decimal tokens quoted in6-decimal USDC", async function () {
    const f = await v3Fixture({ cheap: true });
    const [price, cap] = await f.guard.bounds(f.asset.target, f.quote.target);
    // Around1e-21 quote raw units per asset raw unit, below the former1e18 scale.
    expect(price).to.be.greaterThan(10n ** 14n);
    expect(price).to.be.lessThan(2n * 10n ** 15n);
    expect(cap).to.be.greaterThan(0n);
  });
});
