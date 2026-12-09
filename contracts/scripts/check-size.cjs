#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hre = require('hardhat');
const pkg = require('../package.json');

async function main() {
  const names = ['FusionInventory', 'V4Executor', 'FusionExecutor', 'V3TwapGuard', 'FusionVault', 'IndexVault', 'IndexFactory'];
  for (const venue of (pkg.fusionVenue ? [pkg.fusionVenue] : ['clanker', 'bankr'])) {
    const prefix = venue === 'clanker' ? 'FusionClanker' : 'FusionBankr';
    names.push(prefix + 'Adapter', prefix + 'Factory');
    if (venue === 'clanker') names.push('FusionUsdtRouter', 'FusionQuickBuyRouter');
  }
  const rows = [];
  for (const name of names) {
    const a = await hre.artifacts.readArtifact(name);
    const runtimeBytes = (a.deployedBytecode.length - 2) / 2;
    const initCodeBytes = (a.bytecode.length - 2) / 2;
    const row = {contract: name, source: a.sourceName, runtimeBytes, initCodeBytes,
      runtimeLimit: 24576, initCodeLimit: 49152,
      runtimeHeadroom: 24576 - runtimeBytes,
      sourceSha256: crypto.createHash('sha256').update(fs.readFileSync(a.sourceName)).digest('hex')};
    if (!runtimeBytes || runtimeBytes > row.runtimeLimit || initCodeBytes > row.initCodeLimit) {
      throw new Error(`${name}: empty or oversized contract`);
    }
    rows.push(row);
    console.log(`${name.padEnd(23)} runtime ${String(runtimeBytes).padStart(5)} / 24576, creation ${String(initCodeBytes).padStart(5)} / 49152`);
  }
  fs.mkdirSync('validation', {recursive: true});
  fs.writeFileSync(path.join('validation', 'contract-sizes.json'), JSON.stringify({
    compiler: require('solc').version(), evmVersion: 'cancun', optimizerRuns: 200, viaIR: true,
    note: 'Creation size excludes constructor arguments; deployment planner checks the complete init code.', contracts: rows
  }, null, 2) + '\n');
}
main().catch(e => {console.error(e.message); process.exitCode = 1;});
