const { expect } = require('chai');
const { ethers } = require('hardhat');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BASE, hooksFor, routerOptions, definitionsFor } = require('../../scripts/contracts/deployment-policy.cts');
const address = n => ethers.getAddress(ethers.toBeHex(n, 20));
const cap = 1_000_000n * 10n ** 18n;

describe('Combined deployment planning and manifest boundaries', function () {
  it('prints deployment and planner help from the project root without initializing Hardhat or RPC', function () {
    const root = path.resolve(__dirname, '../..');
    for (const script of ['deploy.cts', 'deploy-local.cts', 'plan-clanker.cjs']) {
      const result = spawnSync(process.execPath, [path.join(root, 'scripts/contracts', script), '--help'], {
        cwd: root, encoding: 'utf8', env: { ...process.env, BASE_RPC_URL: '', HARDHAT_CONFIG: '/unused-help-config.js' }, timeout: 10000,
      });
      expect(result.error, script).eq(undefined); expect(result.status, result.stderr).eq(0);
      expect(result.stdout).match(/read.only|deployment|planning/i);
    }
  });
  it('pins runtime paths from the project root and rejects a conflicting explicit Hardhat config', function () {
    const root = path.resolve(__dirname, '../..');
    const env = { ...process.env }; delete env.HARDHAT_CONFIG; delete env.HARDHAT_NETWORK;
    const code = "const h=require('./scripts/contracts/hardhat-runtime.cts').loadHardhat();if(process.env.HARDHAT_CONFIG!==undefined)throw Error('environment leaked');console.log(h.config.paths.root);";
    const result = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', env, timeout: 10000 });
    expect(result.error).eq(undefined); expect(result.status, result.stderr).eq(0);
    expect(result.stdout.trim()).eq(path.join(root, 'contracts'));
    const conflict = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', env: { ...env, HARDHAT_CONFIG: '/another-project.js' }, timeout: 10000 });
    expect(conflict.status).eq(1); expect(conflict.stderr).include('HARDHAT_CONFIG selects another project');
  });
  it('keeps reviewed asset hooks and USDC wrappers for Clanker launches', function () {
    for (const venue of ['clanker']) {
      const manifest = { contracts: { factory: address(105), implementation: address(104) } };
      const rows = definitionsFor(venue, manifest.contracts, BASE[venue], BASE.usdc, cap, 3000, hooksFor(), 7n, routerOptions({}, BASE.usdc));
      expect(rows.map(x => x[0])).deep.eq(['inventory', 'executor', 'guard', 'adapter', 'implementation', 'factory', 'usdtRouter', 'quickBuyRouter']);
      const typed = definitionsFor(venue, manifest.contracts, BASE[venue], BASE.usdc, cap, 3000, hooksFor(), 7n, routerOptions({}, BASE.usdc), 2);
      expect(typed[1]).deep.eq(['executor', 'FusionExecutor', [BASE.poolManager, hooksFor(), BASE.v3Factory, BASE.v3Router, BASE.weth]]);
      expect(rows[1][2][1]).deep.eq([BASE.clanker.hook, BASE.bankr.hook]);
      expect(rows[6][2]).deep.eq([manifest.contracts.factory]);
    }
    expect(hooksFor([BASE.bankr.hook])).length(2);
  });
  it('does not deploy USDC-only wrappers for a different standalone settlement token', function () {
    expect(routerOptions({}, address(999))).deep.eq({ usdt: false, quickBuy: false });
    expect(() => routerOptions({ deployUsdtRouter: true }, address(999))).to.throw('USDC');
    expect(() => routerOptions({ deployQuickBuyRouter: 'false' }, BASE.usdc)).to.throw('boolean');
  });
  it('rejects Bankr deployment definitions before any deployment', function () {
    expect(() => definitionsFor('bankr', {}, BASE.bankr, BASE.usdc, cap, 3000, hooksFor(), 7n, routerOptions({}, BASE.usdc))).to.throw('UNSUPPORTED_LAUNCH_VENUE');
  });
  it('rejects the retired local deployment CLI before contacting RPC', function () {
    const root = path.resolve(__dirname, '../..');
    const result = spawnSync(process.execPath, ['--import', './scripts/register.mjs', 'scripts/contracts/deploy-local.cts', '--venue', 'bankr'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, LOCAL_BASE_RPC_URL: 'http://invalid.local' }, timeout: 10000,
    });
    expect(result.status).eq(1);
    expect(result.stderr).include('UNSUPPORTED_LAUNCH_VENUE');
  });

});
