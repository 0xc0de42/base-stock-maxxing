const { expect } = require('chai');
const { ethers } = require('hardhat');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { stockPoolLibrary } = require('../../scripts/contracts/export-stock-pools.cts');
const { pools } = require('../../backend/src/catalog/cstockPools.json');

describe('Reviewed stock pools', function () {
  let usdc, aero;

  async function deploy(name, ...args) {
    const contract = await ethers.deployContract(name, args);
    await contract.waitForDeployment();
    return contract;
  }
  async function market() {
    const stock = await deploy('ExecutionTestToken', 'STOCKc', 8);
    const pool = await deploy('VaultCLPoolMock', usdc.target, stock.target);
    await aero.setPool(usdc.target, stock.target, 10, pool.target);
    return { stock: stock.target, pool: pool.target };
  }
  const executor = rows => deploy('AeroStockExecutor', aero.target, usdc.target, rows.map(row => row.stock), rows.map(row => row.pool));

  beforeEach(async function () {
    usdc = await deploy('ExecutionTestToken', 'USDC', 6);
    aero = await deploy('VaultCLFactoryMock');
  });

  it('keeps the Solidity library equal to the reviewed pools', function () {
    const source = readFileSync(path.join(__dirname, '../contracts/vault/A3StockPools.sol'), 'utf8');
    expect(source, 'Run npm --prefix contracts run export:stock-pools').to.equal(stockPoolLibrary(pools));
  });
  it('refuses to write a repeated stock, a bad address or a symbol that could leave its comment', function () {
    const [row] = pools;
    expect(() => stockPoolLibrary([row, { ...row, pool: pools[1].pool }])).to.throw('two pools');
    expect(() => stockPoolLibrary([{ ...row, pool: '0x12' }])).to.throw('invalid address');
    expect(() => stockPoolLibrary([{ ...row, symbol: 'A\nB' }])).to.throw('symbol');
  });
  it('accepts 64 stocks and rejects a 65th', async function () {
    const rows = [];
    for (let i = 0; i < 65; i++) rows.push(await market());
    const full = await executor(rows.slice(0, 64));
    for (const { stock, pool } of rows.slice(0, 64)) expect(await full.poolOf(stock)).to.equal(pool);
    await expect(executor(rows)).to.be.revertedWithCustomError(full, 'InvalidPool');
  });
  it('rejects a pool that is not the factory pool for its stock', async function () {
    const [first, second] = [await market(), await market()];
    const valid = await executor([first, second]);
    for (const pool of [second.pool, ethers.ZeroAddress, aero.target])
      await expect(executor([{ ...first, pool }])).to.be.revertedWithCustomError(valid, 'InvalidPool');
    await expect(executor([first, first])).to.be.revertedWithCustomError(valid, 'InvalidPool');
  });
});
