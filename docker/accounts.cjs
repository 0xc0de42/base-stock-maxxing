'use strict';
const { HDNodeWallet } = require('../frontend/node_modules/ethers');
// Public test credentials. Never use these wallets on a real network.
const mnemonic = 'test test test test test test test test test test test junk';
const assets = {
  ETH: { amount: '1000', decimals: 18 },
  USDC: { amount: '1000000', decimals: 6, address: require('../contracts/config/base-fork.json').settlementToken },
  USDT: { amount: '1000000', decimals: 6, address: require('../frontend/config/base-usdt-route.json').usdt },
  WETH: { amount: '100', decimals: 18, address: '0x4200000000000000000000000000000000000006' }
};
function accounts() {
  return Array.from({ length: 20 }, (_, index) => {
    const path = `m/44'/60'/0'/0/${index}`;
    const wallet = HDNodeWallet.fromPhrase(mnemonic, undefined, path);
    return { index, role: ({ 0: 'deployer', 2: 'creator', 3: 'trader' })[index] ?? 'interactive wallet',
      path, address: wallet.address, privateKey: wallet.privateKey };
  });
}
module.exports = { mnemonic, assets, accounts };
