import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "pg";
import { isAddressEqual } from "viem";
import * as schema from "../../packages/indexer/ponder.schema.js";
import { usdc } from "../../scripts/indexer/anvil.mjs";
import { atHead } from "../../scripts/indexer/at-head.mjs";
import { verifyBalances } from "../../scripts/indexer/balance-evidence.mjs";
import { balanceFixture } from "../../scripts/indexer/balance-fixture.mjs";
import { requireOk, startAnvil, startPonder } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";

test("V5 and V2 projections reconcile against pinned contract reads across a live branch replacement", async (t) => {
  const anvil = await startAnvil();
  t.after(anvil.stop);
  const fixture = await balanceFixture(anvil.rpc);
  const { client, registrations, feePolicy, vault, treasury, investor, escrow, legacy, quote, donation } = fixture;
  const pg = requireOk(await startPostgres());
  const ponder = await startPonder(fixture.sources, anvil.rpc, pg.urls.ponder, "gbalances").catch(
    async (cause: unknown) => {
      requireOk(await pg.stop());
      throw cause;
    },
  );
  t.after(async () => {
    try {
      await ponder.stop();
    } finally {
      requireOk(await pg.stop());
    }
  });
  async function check() {
    const head = await client.getBlock();
    return verifyBalances(ponder, anvil.rpc, head, registrations, feePolicy);
  }
  const initial = await client.getBlock();
  const before = await check();
  const active = before.find((row) => row.vault === vault);
  assert.ok(active && active.cash !== null);
  assert.equal(await fixture.balance(quote, vault, initial.hash), 200n * usdc + active.cash);
  const read = atHead(ponder, initial);
  const assets = await read(schema.vaultAsset);
  const stock = assets.find((item) => isAddressEqual(item.vault, vault));
  assert.ok(stock);
  assert.equal(await fixture.balance(fixture.asset, vault, initial.hash), 200n * usdc + stock.collateral);
  const child = assets.find((item) => isAddressEqual(item.vault, donation.parent) && item.childVault);
  assert.ok(child);
  assert.equal(await fixture.balance(vault, donation.parent, initial.hash), child.collateral + donation.shares);
  const balances = await read(schema.position);
  for (const holder of [investor, treasury]) {
    const position = balances.find((row) => isAddressEqual(row.vault, vault) && isAddressEqual(row.holder, holder));
    assert.equal(position?.balance, 0n);
  }
  const debts = await read(schema.feeBalance);
  const shared = debts.find((row) => isAddressEqual(row.escrow, escrow) && isAddressEqual(row.recipient, treasury));
  assert.ok(shared && shared.outstanding > active.creatorEarnings);
  const zeroQuote = async () => {
    const settlements = await atHead(ponder, await client.getBlock())(schema.settlement);
    return settlements.filter((row) => isAddressEqual(row.vault, legacy) && row.quote === 0n);
  };
  assert.equal((await zeroQuote()).length, 2);
  const id = await client.snapshot();
  const orphan = await fixture.orphan();
  const changed = await check();
  assert.notDeepEqual(changed, before);

  // Replace an entire mint and fee split with one claim for the shared
  // recipient, redirected to a third party at the same height.
  await client.revert({ id });
  const claim = await fixture.claim();
  assert.equal(claim.blockNumber, orphan.blockNumber);
  assert.notEqual(claim.blockHash, orphan.blockHash);
  assert.deepEqual(await check(), before);
  const replacement = atHead(ponder, { number: claim.blockNumber, hash: claim.blockHash });
  const claims = await replacement(schema.feeClaim);
  const combined = claims.find((row) => isAddressEqual(row.recipient, treasury));
  assert.ok(combined && isAddressEqual(combined.destination, investor));
  assert.equal(combined.amount, shared.outstanding);
  const logs = await replacement(schema.eventLog);
  for (const tx of [orphan, fixture.reverted])
    assert.ok(!logs.some((row) => row.transactionHash === tx.transactionHash));

  const proof = await ponder.ready(claim.blockHash);
  requireOk(await pg.publish(proof));
  const reader = new Client({ connectionString: pg.urls.fusion });
  try {
    await reader.connect();
    const restored = await reader.query(
      `SELECT s.supply FROM chain_v1.vault_state s JOIN chain_v1.stream_head h USING(scope_id, generation_id, stream_id)
       WHERE h.through_hash = $1 AND s.vault = $2`,
      [claim.blockHash, vault.toLowerCase()],
    );
    assert.deepEqual(restored.rows, [{ supply: active.supply.toString() }]);
    const final = await fixture.close();
    const after = await check();
    assert.equal(after.find((row) => row.vault === legacy)?.closed, true);
    assert.equal((await zeroQuote()).length, 3);
    const rows = await reader.query(
      `
      SELECT s.vault, s.supply, sum(p.balance) AS held
      FROM chain_v1.vault_state s JOIN chain_v1.position p USING(scope_id, generation_id, stream_id, vault)
      JOIN chain_v1.stream_head h USING(scope_id, generation_id, stream_id)
      WHERE h.through_hash = $1
      GROUP BY s.vault, s.supply
      HAVING sum(p.balance) = s.supply
    `,
      [final.blockHash],
    );
    assert.equal(rows.rowCount, registrations.length);
    await assert.rejects(reader.query("UPDATE chain_v1.vault_state SET supply = 0"), { code: "42501" });
    t.diagnostic(
      `Verified ${after.length} vaults, ${after.reduce((sum, row) => sum + row.positions, 0)} holder balances, and ${after.reduce((sum, row) => sum + row.holdings, 0)} holdings at ${final.blockHash}`,
    );
  } finally {
    await reader.end();
  }
});
