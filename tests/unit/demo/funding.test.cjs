'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { accounts } = require('../../../scripts/demo/accounts.cjs');
const { validateAccounts, verifyFunding } = require('../../../scripts/demo/funding.cjs');
test('funding rejects an existing random-account demo or fewer than 20 wallets', async () => {
  const wallets = accounts().map(a => a.address);
  for (const actual of [wallets.slice(0, 10), [...wallets].reverse(), ['0x75F3599f7ED686FE87C5E2e30C86d0578D2A7016', ...wallets.slice(1)]]) {
    await assert.rejects(validateAccounts({ send: async method => { assert.equal(method, 'eth_accounts'); return actual; } }), /public test accounts/);
  }
  assert.equal((await validateAccounts({ send: async () => wallets })).length, 20);
});
test('restart refuses missing funding record instead of silently allocating again', async () => {
  await assert.rejects(verifyFunding({}, undefined), /Funding report missing/);
});
test('account preparation clears forked delegation and refuses arbitrary contract code before any write', async () => {
  const { prepareAccounts } = require('../../../scripts/demo/funding.cjs');
  const wallets = accounts().map(a => a.address), codes = new Map(wallets.map(a => [a, '0xef0100' + '12'.repeat(20)]));
  const writes = [];
  const provider = {
    getCode: async address => codes.get(address),
    send: async (method, args) => {
      if (method === 'eth_accounts') return wallets;
      assert.equal(method, 'anvil_setCode'); writes.push(args); codes.set(...args);
    }
  };
  codes.set(wallets[19], '0x60006000');
  await assert.rejects(prepareAccounts(provider), /Unexpected contract code/);
  assert.equal(writes.length, 0);
  codes.set(wallets[19], '0x');
  const original = await prepareAccounts(provider);
  assert.equal(original.length, 20);
  assert.equal(writes.length, 20);
  assert([...codes.values()].every(code => code === '0x'));
});
