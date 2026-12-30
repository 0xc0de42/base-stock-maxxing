import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { asc } from "@ponder/client";
import { Interface } from "ethers";
import { z } from "zod";
import { accountTrades, tradeLog } from "../../backend/src/assets/basketTrades.js";
import * as schema from "../../packages/indexer/ponder.schema.js";
import { eventId, scopeId } from "./anvil.mjs";
import { requireOk, type Ponder } from "./local.mjs";
import type { Fixture } from "./replay-fixture.mjs";

async function compiledAbi(name: string) {
  const path = `contracts/artifacts/contracts/vault/${name}.sol/${name}.json`;
  const artifact = z.object({ abi: z.array(z.unknown()) }).parse(JSON.parse(await readFile(path, "utf8")));
  return new Interface(JSON.stringify(artifact.abi));
}
const kinds = [
  "PortfolioCreated",
  "Transfer",
  "Deposited",
  "Redeemed",
  "CashReinvested",
  "FeeCharged",
  "Closed",
  "Credited",
  "Claimed",
  "CreatorRecipientUpdated",
];
const tradeKinds = new Set(["PortfolioCreated", "Deposited", "Redeemed", "CashReinvested"]);

// This test oracle uses the compiled contract ABIs and every transaction's
// full receipt, independent of Ponder's filters and discovery callbacks.
export async function capture(fixture: Fixture) {
  const { client, sources, vaults } = fixture;
  const { hash, number, timestamp } = await client.getBlock();
  const head = { hash, number, timestamp };
  const factories = new Set(sources.map((item) => item.contracts.factory));
  const emitters = new Map<string, string>();
  for (const { factory, vault, escrow } of vaults) {
    for (const address of [factory, vault, escrow]) emitters.set(address.toLowerCase(), factory.toLowerCase());
  }
  const topics = new Map<string, string>();
  for (const name of ["ClankerVaultFactory", "ClankerVault", "VaultFeeEscrow"]) {
    (await compiledAbi(name)).forEachEvent((event) => {
      if (kinds.includes(event.name)) topics.set(event.topicHash, event.name);
    });
  }
  const start = Math.min(...sources.map((item) => item.deploymentBlock));
  const heights = Array.from({ length: Number(number) - start + 1 }, (_, i) => BigInt(start + i));
  const blocks = await Promise.all(heights.map((blockNumber) => client.getBlock({ blockNumber })));
  const times = new Map(blocks.map((block) => [Number(block.number), Number(block.timestamp) * 1000]));
  let outside = 0;
  const receipts = await Promise.all(
    blocks.flatMap((block) => block.transactions.map((hash) => client.getTransactionReceipt({ hash }))),
  );
  const raw = receipts.flatMap((tx) => {
    const block = blocks[Number(tx.blockNumber) - start];
    assert.equal(tx.status, "success");
    assert.equal(tx.blockHash, block.hash);
    assert.equal(tx.transactionHash, block.transactions[tx.transactionIndex]);
    return tx.logs.flatMap((log) => {
      const emitter = log.address.toLowerCase();
      const sourceId = emitters.get(emitter);
      const kind = log.topics[0] && topics.get(log.topics[0]);
      if (kind === "Credited" && emitter === fixture.ignoredEscrow.toLowerCase()) outside++;
      if (!kind || !sourceId) return [];
      return [
        {
          scopeId,
          streamId: "local",
          sourceId,
          emitter,
          kind,
          eventId: eventId(log),
          blockNumber: block.number,
          blockHash: block.hash,
          blockTimestamp: block.timestamp,
          transactionHash: tx.transactionHash,
          transactionIndex: tx.transactionIndex,
          logIndex: log.logIndex,
          topics: log.topics,
          data: log.data,
        },
      ];
    });
  });
  assert.equal(outside, 2);
  assert.deepEqual(new Set(raw.map((row) => row.kind)), new Set(kinds));
  const checkpoints = blocks.map((block) => {
    const logs = raw.filter((log) => log.blockHash === block.hash);
    const sourceCounts = Object.fromEntries(
      sources.flatMap(({ deploymentBlock, contracts: { factory } }) =>
        deploymentBlock > block.number ? [] : [[factory, logs.filter((log) => log.sourceId === factory).length]],
      ),
    );
    return {
      scopeId,
      streamId: "local",
      fromBlock: block.number,
      throughBlock: block.number,
      throughHash: block.hash,
      throughTimestamp: block.timestamp,
      previousHash: block.number === BigInt(start) ? null : block.parentHash,
      logCount: logs.length,
      sourceCounts,
    };
  });
  const trades = raw
    .filter((log) => tradeKinds.has(log.kind))
    .map((log) =>
      tradeLog.parse({
        ...log,
        address: log.emitter,
        blockNumber: Number(log.blockNumber),
        index: log.logIndex,
        removed: false,
      }),
    );
  const ledger = requireOk(accountTrades(trades, factories, times, Number(timestamp) * 1000));
  assert.equal(ledger.launches.size, vaults.length);
  assert.equal(ledger.launches.get(vaults[1].vault.toLowerCase())?.isolated, false);
  const debts = await fixture.debts(head.hash);
  return { head, raw, checkpoints, ledger, debts };
}
export type Reference = Awaited<ReturnType<typeof capture>>;

export async function verifyReplay(indexer: Ponder, fixture: Fixture, expected: Reference) {
  const { db } = indexer.client;
  const { generationId } = indexer;
  const { eventLog, checkpoint } = schema;
  const logs = await db
    .select()
    .from(eventLog)
    .orderBy(asc(eventLog.blockNumber), asc(eventLog.transactionIndex), asc(eventLog.logIndex));
  const rows = await db.select().from(checkpoint).orderBy(asc(checkpoint.throughBlock));
  assert.deepEqual(
    logs,
    expected.raw.map((row) => ({ ...row, generationId })),
  );
  assert.deepEqual(
    rows,
    expected.checkpoints.map((row) => ({ ...row, generationId })),
  );
  const escrows = await db.select().from(schema.feeEscrow);
  const balances = await db.select().from(schema.feeBalance);
  const claims = await db.select().from(schema.feeClaim);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].recipient, fixture.account.toLowerCase());
  assert.equal(claims[0].destination, fixture.investor.toLowerCase());
  assert.equal(claims[0].amount, 450_000n);
  assert.equal(escrows.length, fixture.vaults.length);
  for (const [i, item] of fixture.vaults.entries()) {
    const debt = expected.debts[i];
    const escrow = escrows.find((row) => row.escrow === debt.escrow);
    assert.ok(escrow);
    assert.equal(escrow.vault, item.vault.toLowerCase());
    assert.equal(escrow.sourceId, item.factory.toLowerCase());
    assert.equal(escrow.initialCreatorRecipient, fixture.account.toLowerCase());
    assert.equal(escrow.creatorRecipient, (i === 1 ? fixture.treasury : fixture.account).toLowerCase());
    assert.ok(
      expected.checkpoints.some(
        (row) => row.throughHash === escrow.bindingHash && row.throughBlock === escrow.bindingBlock,
      ),
    );
    const amounts = balances.filter((row) => row.escrow === debt.escrow);
    assert.equal(
      amounts.reduce((sum, row) => sum + row.outstanding, 0n),
      debt.total,
    );
    for (const { recipient, amount } of debt.amounts) {
      const balance: (typeof amounts)[number] | undefined = amounts.find(
        (row) => row.recipient === recipient && row.currency === escrow.settlementToken,
      );
      if (i === 2) assert.equal(balance, undefined);
      else {
        assert.ok(balance);
        assert.equal(balance.credited - balance.claimed, amount);
        assert.equal(balance.outstanding, amount);
      }
    }
  }
}
