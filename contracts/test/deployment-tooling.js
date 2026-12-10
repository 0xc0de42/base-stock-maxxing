const { expect } = require('chai');
const { ethers } = require('hardhat');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BASE, hooksFor, routerOptions, definitionsFor, bankrPolicy } = require('../../scripts/contracts/deployment-policy.cjs');
const address = n => ethers.getAddress(ethers.toBeHex(n, 20));
const cap = 1_000_000n * 10n ** 18n;

function nativePolicy() {
  const ranges = Array.from({ length: 17 }, () => ({ min: 0n, max: 10_000n, dflt: 0n }));
  ranges[13] = { min: 1000n, max: 1_000_000_000n, dflt: 1_000_000n };
  return { paused: false, gated: false, allowedFlags: 2n, padCount: 7n, quoteAllowed: true,
    pad: { ranges, flags: 2n, terms: { steadySharesWad: [], decay: { on: false, autoLpBps: 0n, sharesWad: [] } } },
    limits: ranges.map(({ min, max }) => ({ min, max })),
    registered: { operator: address(500), signer: ethers.ZeroAddress, paused: false },
    quoteTerms: { allowed: true, mode: 0n, decimals: 6n } };
}
describe('Combined deployment planning and manifest boundaries', function () {
  it('prints deployment and planner help from the project root without initializing Hardhat or RPC', function () {
    const root = path.resolve(__dirname, '../..');
    for (const script of ['deploy.cjs', 'deploy-local.cjs', 'plan-clanker.cjs', 'plan-bankr.cjs']) {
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
    const code = "const h=require('./scripts/contracts/hardhat-runtime.cjs').loadHardhat();if(process.env.HARDHAT_CONFIG!==undefined)throw Error('environment leaked');console.log(h.config.paths.root);";
    const result = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', env, timeout: 10000 });
    expect(result.error).eq(undefined); expect(result.status, result.stderr).eq(0);
    expect(result.stdout.trim()).eq(path.join(root, 'contracts'));
    const conflict = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', env: { ...env, HARDHAT_CONFIG: '/another-project.js' }, timeout: 10000 });
    expect(conflict.status).eq(1); expect(conflict.stderr).include('HARDHAT_CONFIG selects another project');
  });
  it('keeps the Bankr adapter bound to the predicted factory and adds both USDC wrappers for either venue', function () {
    for (const venue of ['clanker', 'bankr']) {
      const manifest = { contracts: { factory: address(105), implementation: address(104) } };
      const rows = definitionsFor(venue, manifest.contracts, BASE[venue], BASE.usdc, cap, 3000, hooksFor(), 7n, routerOptions({}, BASE.usdc));
      expect(rows.map(x => x[0])).deep.eq(['inventory', 'executor', 'guard', 'adapter', 'implementation', 'factory', 'usdtRouter', 'quickBuyRouter']);
      const typed = definitionsFor(venue, manifest.contracts, BASE[venue], BASE.usdc, cap, 3000, hooksFor(), 7n, routerOptions({}, BASE.usdc), 2);
      expect(typed[1]).deep.eq(['executor', 'FusionExecutor', [BASE.poolManager, hooksFor(), BASE.v3Factory, BASE.v3Router, BASE.weth]]);
      expect(rows[1][2][1]).deep.eq([BASE.clanker.hook, BASE.bankr.hook]);
      expect(rows[6][2]).deep.eq([manifest.contracts.factory]);
      if (venue === 'bankr') expect(rows[3][2]).deep.eq([manifest.contracts.factory, BASE.bankr.factory, 7n]);
    }
    expect(hooksFor([BASE.bankr.hook])).length(2);
  });
  it('does not deploy USDC-only wrappers for a different standalone settlement token', function () {
    expect(routerOptions({}, address(999))).deep.eq({ usdt: false, quickBuy: false });
    expect(() => routerOptions({ deployUsdtRouter: true }, address(999))).to.throw('USDC');
    expect(() => routerOptions({ deployQuickBuyRouter: 'false' }, BASE.usdc)).to.throw('boolean');
  });
  it('requires Bankr native gate, allocation, quote, supply and transfer policy to permit Fusion', function () {
    expect(bankrPolicy(nativePolicy(), cap, 7n, 6).blockers).deep.eq([]);
    const gated = nativePolicy(); gated.gated = true;
    expect(bankrPolicy(gated, cap, 7n, 6).blockers.map(x => x.code)).include('LAUNCH_GATED');
    const blocked = nativePolicy(); blocked.paused = true; blocked.pad.flags = 0n; blocked.quoteAllowed = false;
    blocked.pad.ranges[15].min = 1n; blocked.pad.ranges[2].min = 1n;
    const codes = bankrPolicy(blocked, 1n, 8n, 6).blockers.map(x => x.code);
    for (const code of ['FACTORY_PAUSED', 'UNKNOWN_PAD', 'ALLOCATIONS_DISABLED', 'CAP_REQUIRED', 'DECAY_REQUIRED', 'SUPPLY_RANGE', 'QUOTE_DISABLED']) expect(codes).include(code);
  });
  it('retains required signatures and native price attestations as launch requirements', function () {
    const policy = nativePolicy(); policy.registered.signer = address(501); policy.quoteTerms.mode = 2n;
    expect(bankrPolicy(policy, cap, 7n, 6).warnings.map(x => x.code)).deep.eq(['SIGNED_LAUNCH', 'PRICE_ATTESTATION']);
    policy.pad.flags |= 16n; policy.allowedFlags |= 16n; policy.pad.terms.steadySharesWad = [1n];
    expect(bankrPolicy(policy, cap, 7n, 6).blockers.map(x => x.code)).include('TAKEOVER_ENABLED').and.include('OPERATOR_SHARE');
  });
});
