import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Contract, Interface, JsonRpcProvider, formatUnits } from 'ethers';
import fork from '../../contracts/config/base-fork.json';
import { IndexClient } from '../src/fusion/index/client';
import { parseIndexDeployment } from '../src/fusion/index/types';
import { INDEX_ERC20_ABI, INDEX_VAULT_ABI } from '../src/fusion/index/abi';
import { demoPortfolio } from '../src/fusion/live/demoPopulation';
import { asAddress, hashValue } from '../src/fusion/live/units';

/** Uses the same reviewed, simulated deposit-index client as the selected UI. */
export async function populateIndexDemo(config: Record<string, unknown>, origin: URL, rpcUrl: URL,
  options: { state: string; history: number; live: number }) {
  const manifest = parseIndexDeployment(config.indexDeployment);
  if (manifest.chainId !== 31337 || config.localWalletRpc !== rpcUrl.origin) throw new Error('Expected the configured local index fork.');
  const dir = resolve(options.state); mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'runner.lock');
  writeFileSync(lock, String(process.pid), { flag: 'wx', flush: true });
  const rpc = new JsonRpcProvider(rpcUrl.href, undefined, { cacheTimeout: -1, pollingInterval: 100 });
  const app = new JsonRpcProvider(new URL('/api/rpc', origin).href, undefined, { cacheTimeout: -1 });
  const client = new IndexClient(manifest, rpc);
  const json = (v: unknown) => JSON.stringify(v, (_, v) => typeof v === 'bigint' ? String(v) : v, 2);
  const read = (name: string): any => { try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; } };
  const save = (name: string, value: unknown) => {
    const file = join(dir, name), temporary = file + '.tmp';
    writeFileSync(temporary, json(value), { flush: true }); renameSync(temporary, file);
  };
  const stop = new AbortController(); const abort = () => stop.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  try {
    if ((await rpc.getBlock(fork.blockNumber))?.hash !== fork.blockHash || (await rpc.getNetwork()).chainId !== 31337n) throw new Error('Wrong pinned local fork.');
    const creator = await rpc.getSigner(2), trader = await rpc.getSigner(3);
    const creatorAddress = asAddress(creator.address), traderAddress = asAddress(trader.address);
    const clockHead = await client.block(), clockPending = await rpc.getBlock('pending');
    if (clockPending && clockPending.timestamp !== clockHead.timestamp) {
      await rpc.send('evm_setNextBlockTimestamp', [Math.max(clockHead.timestamp + 1, clockPending.timestamp)]); await rpc.send('evm_mine', []);
    }
    const head = await client.block();
    if ((await app.getBlock(head.number))?.hash !== head.hash) throw new Error('App and wallet fork disagree.');
    await client.validate(head);
    const identity = hashValue({ scenario: 'deposit-index-v1', manifest, history: options.history, creatorAddress, traderAddress });
    if (!read('run.json')) {
      // Check every constituent before advancing the local clock or sending transactions.
      const assets = new Set(Array.from({ length: 6 }, (_, i) => demoPortfolio(i, options.history, '').form.picks).flat().map(p => p.asset));
      for (const asset of assets) await client.route(asAddress(asset), head);
      save('run.json', { identity, epoch: head.timestamp, block: head.number, hash: head.hash, manifest, creatorAddress, traderAddress });
    }
    const run = read('run.json');
    if (run.identity !== identity || (await rpc.getBlock(run.block))?.hash !== run.hash) throw new Error('Journal does not match this fork/scenario.');
    const usdc = new Contract(manifest.settlementToken, INDEX_ERC20_ABI, rpc);
    let nextLive = 0;
    for (let i = 0; i < options.history + options.live && !stop.signal.aborted; i++) {
      const slot = demoPortfolio(i, options.history, ''), symbol = slot.form.symbol, name = symbol + '.json';
      let journal = read(name);
      if (journal?.complete) {
        if ((await rpc.getBlock(journal.block))?.hash !== journal.blockHash) throw new Error('Completed receipt block changed: ' + symbol);
        if (slot.phase.kind === 'live') nextLive = Math.max(nextLive, (journal.completedWallTime ?? Date.now()) + 60000);
        continue;
      }
      if (journal?.creationHash && !journal.creation) {
        const receipt = await rpc.getTransactionReceipt(journal.creationHash);
        if (receipt?.status === 1) {
          await client.market(journal.vault, creatorAddress);
          journal.creation = receipt.hash;
          journal.creatorSpent = BigInt(journal.creatorBefore) - await usdc.balanceOf(creatorAddress, { blockTag: receipt.blockNumber });
          save(name, journal);
        }
      }
      if (journal?.depositHash && !journal.deposit) {
        const receipt = await rpc.getTransactionReceipt(journal.depositHash);
        if (receipt?.status === 1) { journal.deposit = receipt.hash; journal.depositBlock = receipt.blockNumber; save(name, journal); }
      }
      if (journal && !journal.creation) throw new Error('Interrupted unconfirmed creation; inspect ' + name + ' before continuing.');
      if (journal?.depositPending && !journal.deposit) throw new Error('Interrupted unconfirmed deposit; inspect ' + name + ' before continuing.');
      if (slot.phase.kind === 'live') {
        await sleep(Math.max(0, nextLive - Date.now()), undefined, { signal: stop.signal }); nextLive = Date.now() + 60000;
      }
      const tip = await client.block(), pending = await rpc.getBlock('pending');
      if ((await app.getBlock(tip.number))?.hash !== tip.hash) throw new Error('App and wallet fork disagree.');
      const scheduled = slot.phase.kind === 'history' ? run.epoch + slot.phase.offsetSeconds : tip.timestamp;
      if (scheduled > tip.timestamp || !pending || pending.timestamp < tip.timestamp) {
        await rpc.send('evm_setNextBlockTimestamp', [Math.max(scheduled, tip.timestamp + 1)]); await rpc.send('evm_mine', []);
      }
      if (!journal) {
        const q = await client.prepareCreate(creatorAddress, { name: slot.form.name, symbol, description: 'Local fork demo: ' + slot.form.name,
          budgetUsdc: '10', slippagePercent: '3', picks: slot.form.picks.map(p => ({ address: p.asset, weight: p.weight })) });
        journal = { symbol, phase: slot.phase, vault: q.predictedVault, creatorBefore: await usdc.balanceOf(creatorAddress), traderBefore: await usdc.balanceOf(traderAddress) };
        save(name, journal);
        const receipt = await client.execute(q, creator, () => {}, () => true, event => { if (event.kind === 'swap' && event.hash) { journal.creationHash = event.hash; save(name, journal); } });
        journal.creation = receipt.hash; journal.creatorSpent = journal.creatorBefore - await usdc.balanceOf(creatorAddress); save(name, journal);
      }
      if (!journal.deposit) {
        const q = await client.prepareDeposit(traderAddress, journal.vault, formatUnits(slot.buyUsdcRaw, 6), '3');
        journal.depositPending = true; save(name, journal);
        const receipt = await client.execute(q, trader, () => {}, () => true, event => { if (event.kind === 'swap' && event.hash) { journal.depositHash = event.hash; save(name, journal); } });
        journal.deposit = receipt.hash; journal.depositBlock = receipt.blockNumber; save(name, journal);
      }
      const market = await client.market(journal.vault, traderAddress);
      const traderSpent = BigInt(journal.traderBefore) - await usdc.balanceOf(traderAddress);
      const receipt = await rpc.getTransactionReceipt(journal.deposit), iface = new Interface(INDEX_VAULT_ABI);
      const event = receipt?.logs.filter(l => l.address.toLowerCase() === journal.vault.toLowerCase())
        .map(l => { try { return iface.parseLog(l); } catch { return null; } })
        .find(e => e?.name === 'Deposited' && e.args.holder.toLowerCase() === traderAddress.toLowerCase());
      if (receipt?.status !== 1 || !event || event.args.shares !== market.userShares || event.args.spentQuote !== traderSpent)
        throw new Error('Deposit receipt does not match the wallet deltas.');
      if (market.userShares <= 0n || traderSpent <= 0n || traderSpent > slot.buyUsdcRaw || BigInt(journal.creatorSpent) > 10000000n) throw new Error('Deposit balance verification failed.');
      for (const h of market.holdings) if (await new Contract(h.token.address, INDEX_ERC20_ABI, rpc).balanceOf(journal.vault) < h.amount) throw new Error('Collateral coverage failed.');
      Object.assign(journal, { complete: true, completedWallTime: Date.now(), traderSpent, traderShares: market.userShares, backingUsdc: market.backingUsdc, block: market.block.number, blockHash: market.block.hash, timestamp: market.block.timestamp });
      save(name, journal); console.log(json({ symbol, vault: journal.vault, creation: journal.creation, deposit: journal.deposit, traderSpent }));
    }
  } finally { process.off('SIGINT', abort); process.off('SIGTERM', abort); rpc.destroy(); app.destroy(); unlinkSync(lock); }
}
