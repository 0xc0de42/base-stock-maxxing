import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { Contract, JsonRpcProvider } from 'ethers';
import { forkVenueAdapter, loadLiveLibrary } from './fork-cases/fixture.mjs';
import { erc20, marketReference } from './fork-cases/market-reference.mjs';
import pin from '../../contracts/config/base-fork.json' with { type: 'json' };

// Seed the two distinct registered markets the wallet and trading cases target.
const origin = new URL(process.env.FRONTEND_URL);
const endpoint = new URL(process.env.LOCAL_BASE_RPC_URL);
for (const url of [origin, endpoint]) assert.equal(url.href, 'http://127.0.0.1:' + url.port + '/');
const output = process.argv[2];
// With an existing aged fixture, reuse its registered pair and renew only the history.
const refreshHistory = process.argv[4] === '--refresh-history';
assert(output, 'Supply a new evidence path for the two confirmed markets');
const rpc = new JsonRpcProvider(endpoint.href, undefined, { pollingInterval: 200, cacheTimeout: -1, batchMaxCount: 5 });
const lib = await loadLiveLibrary();
try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  assert.equal((await rpc.send('anvil_nodeInfo', [])).forkConfig.forkBlockNumber, Number(process.env.QA_FORK_BLOCK_NUMBER || pin.blockNumber));
  assert.equal((await rpc.getBlock(pin.blockNumber)).hash, pin.blockHash);
  const restored = await rpc.getBlock('latest');
  const previous = await rpc.getBlock(restored.number - 1);
  await rpc.send('evm_setNextBlockTimestamp', [Math.max(previous.timestamp, restored.timestamp) + 1]);
  await rpc.send('evm_mine', []);
  const config = await (await fetch(new URL('/api/config', origin))).json();
  assert(config.configured && new URL(config.localWalletRpc).href === endpoint.href);
  const signer = await rpc.getSigner(2);
  const prior = process.argv[3] ? JSON.parse(await readFile(process.argv[3], 'utf8')) : undefined;
  assert(!refreshHistory || prior?.bankr?.tradedToken && prior?.clanker?.tradedToken, 'Supply a seeded history file to refresh');
  const results = refreshHistory ? structuredClone(prior) : {};
  await writeFile(output, '{}\n', {flag:'wx'});
  for (const venue of refreshHistory ? [] : ['bankr', 'clanker']) {
    const manifest = config.deployments[venue];
    const backend = new lib.LiveBackend(manifest, rpc, () => Promise.resolve(signer),
      forkVenueAdapter(lib, venue, origin), Object.values(config.deployments));
    const {form, funding} = lib.demoPortfolio(0, 2, 'ipfs://fusion-fork-fixture/{symbol}');
    Object.assign(form, {name: 'QA ' + venue, symbol: venue === 'bankr' ? 'QABANKR' : 'QACLANKER',
      creatorShares: '100000', picks: [{asset:'0xc6113b61cCf7184C44C12016E6739ac40f48CcCC',weight:'65'},
        {asset:'0x7da8dE695e6fC0A8e53e764108f613896912E9B2',weight:'35'}]});
    if (prior) {
      form.name = 'Quiet ' + venue;
      form.symbol = venue === 'bankr' ? 'QUIETBANKR' : 'QUIETCLANK';
    }
    if (process.env.QA_SYMBOL_PREFIX) form.symbol = process.env.QA_SYMBOL_PREFIX + (prior ? 'Q' : 'T') + (venue === 'bankr' ? 'B' : 'C');
    if (venue === 'bankr') Object.assign(funding, {reserveBudget:'0',minimumCreatorShares:'100000'});
    let review = await lib.prepareOriginalLaunch(backend, signer.address, form, funding);
    assert.equal(review.plan.blockers.length, 0, JSON.stringify(review.plan.blockers));
    if (review.plan.simulation === 'needs-approval') review = await lib.reprepareApprovedLaunch(backend, review);
    assert.equal(review.plan.simulation, 'passed', JSON.stringify(review.plan.blockers));
    const launch = await backend.executeLaunch(review.plan);
    await lib.verifyOriginalLaunch(backend, review.plan, launch);
    results[venue] = {factory:manifest.contracts.factory, creator:signer.address, hash:launch.hash,
      token:launch.createdToken, vault:launch.createdVault, block:launch.blockNumber, assets:review.draft.basket.assets};
    console.log(venue, results[venue]);
    await writeFile(output, JSON.stringify(results,null,2)+'\n');
  }
  if (prior) {
    const buyer = await rpc.getSigner(3);
    const pools = [];
    for (const [venue, market] of Object.entries(results)) {
      const manifest = config.deployments[venue];
      assert.equal(prior[venue].factory, manifest.contracts.factory);
      assert.equal(market.factory, manifest.contracts.factory);
      market.tradedToken = refreshHistory ? prior[venue].tradedToken : prior[venue].token;
      const backend = new lib.LiveBackend(manifest, rpc, () => Promise.resolve(buyer),
        venue === 'bankr' ? lib.bankrVenue : lib.clankerVenue, Object.values(config.deployments));
      // History fixtures deliberately exercise pool trading; registered-row Quick Buy issues backing now.
      const buy = async token => {
        const factory = new Contract(manifest.contracts.factory, ['function vaultOf(address) view returns(address)'], rpc);
        const request = {kind: 'poolBuy', vault: await factory.vaultOf(token), amountIn: 1000000n, minOut: 1n};
        let plan = await backend.quoteAction(buyer.address, request, 100);
        if (plan.simulation === 'needs-approval') {
          await backend.approve(plan);
          plan = await backend.quoteAction(buyer.address, request, 100);
        }
        assert.equal(plan.simulation, 'passed', JSON.stringify(plan.blockers));
        return backend.execute(plan);
      };
      const quote = new Contract(manifest.settlementToken, erc20, rpc);
      const reference = (head, token) => marketReference(rpc, manifest, head, new Contract(token, erc20, rpc), quote);
      // A new one-sided pool can start on a tick boundary with zero active liquidity.
      if ((await reference(await rpc.getBlock('latest'), market.token)).liquidity === 0n) {
        market.quietActivationHash = (await buy(market.token)).hash;
      }
      pools.push({market, buy, reference});
    }
    // Age launch and activation swaps out before creating the only in-window trades.
    await rpc.send('evm_increaseTime', [86401]);
    await rpc.send('evm_mine', []);
    for (const {market, buy} of pools) market.tradeHash = (await buy(market.tradedToken)).hash;
    const head = await rpc.getBlock('latest');
    for (const {market, reference} of pools) {
      const [quiet, traded] = await Promise.all([reference(head, market.token), reference(head, market.tradedToken)]);
      assert(quiet.liquidity > 0n && traded.liquidity > 0n, 'M3 needs two active pools');
      assert.equal(quiet.swaps.length, 0, 'Quiet pool must have no in-window swaps');
      assert.equal(quiet.turnover, 0n);
      assert(traded.turnover > 0n && traded.swaps.some(swap => swap.hash === market.tradeHash), 'Missing traded pool fill');
      market.history = {block:head.number, blockHash:head.hash, quietLiquidity:quiet.liquidity.toString(),
        tradedLiquidity:traded.liquidity.toString(), quietTurnover:quiet.turnover.toString(), tradedTurnover:traded.turnover.toString()};
    }
    await writeFile(output, JSON.stringify(results,null,2)+'\n');
  }
} finally { rpc.destroy(); }
