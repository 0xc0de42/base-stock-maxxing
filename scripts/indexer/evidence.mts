import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { asc } from "@ponder/client";
import type { Pool } from "pg";
import { z } from "zod";
import * as schema from "../../packages/indexer/ponder.schema.js";
import { scopeId, shares, spent, amounts, type Creation, type Deployment } from "./anvil.mjs";
import type { Ponder } from "./local.mjs";

export async function checkChain(indexer: Ponder, deployment: Deployment, creations: Creation[], through: bigint) {
  const { db } = indexer.client;
  const start = deployment.anchor.blockNumber;
  const stream = { scopeId, generationId: indexer.generationId, streamId: "local" };
  const sourceId = deployment.address.toLowerCase();
  const [source] = await db.select().from(schema.source);
  assert.equal(source.anchorHash, deployment.anchor.blockHash);
  assert.equal(source.startBlock, start);
  assert.equal(source.sourceId, sourceId);
  assert.equal(source.version, 5);
  const checkpoints = await db.select().from(schema.checkpoint).orderBy(asc(schema.checkpoint.throughBlock));
  assert.equal(checkpoints.length, Number(through - start + 1n));
  for (const [index, row] of checkpoints.entries()) {
    const height = start + BigInt(index);
    const block = await deployment.client.getBlock({ blockNumber: height });
    const logCount = 2 * creations.filter((item) => item.block.hash === block.hash).length;
    assert.deepEqual(row, {
      ...stream,
      fromBlock: height,
      throughBlock: height,
      throughHash: block.hash,
      throughTimestamp: block.timestamp,
      previousHash: height === start ? null : block.parentHash,
      logCount,
      sourceCounts: { [sourceId]: logCount },
    });
  }
  const raw = await db
    .select()
    .from(schema.eventLog)
    .orderBy(asc(schema.eventLog.blockNumber), asc(schema.eventLog.logIndex));
  assert.deepEqual(
    raw,
    creations.flatMap(({ block, logs, seedId, eventId }) =>
      logs.map((log, i) => ({
        ...stream,
        eventId: i === 0 ? seedId : eventId,
        kind: log.eventName,
        sourceId,
        blockNumber: block.number,
        blockHash: block.hash,
        blockTimestamp: block.timestamp,
        emitter: log.address.toLowerCase(),
        transactionHash: log.transactionHash,
        transactionIndex: log.transactionIndex,
        logIndex: log.logIndex,
        topics: log.topics,
        data: log.data,
      })),
    ),
  );
  const portfolios = await db.select().from(schema.portfolio);
  const settlements = await db.select().from(schema.settlement);
  assert.equal(portfolios.length, creations.length);
  assert.equal(settlements.length, creations.length);
  for (const { vault, creator, eventId, seedId, block } of creations) {
    assert.deepEqual(
      portfolios.find((p) => p.vault === vault),
      {
        ...stream,
        sourceId,
        factory: sourceId,
        creator,
        vault,
        token: vault,
        creationEventId: eventId,
        seedEventId: seedId,
        initialShares: shares,
        initialSpend: spent,
        launchBlock: block.number,
        isolated: true,
        name: "Stock Basket",
        symbol: "STOK",
      },
    );
    assert.deepEqual(
      settlements.find((s) => s.vault === vault),
      {
        ...stream,
        eventId: seedId,
        vault,
        actor: creator,
        kind: "Deposited",
        shares,
        quote: spent,
        amounts,
      },
    );
  }
  return checkpoints;
}

export async function progress(pool: Pool, generation: string) {
  const key = [scopeId, generation];
  const match = "scope_id=$1 AND generation_id=$2 AND stream_id='local' AND consumer='fusion'";
  const cursor = await pool.query(
    `SELECT through_block,through_hash,partial_block,version,epoch
    FROM fusion_app.consumer_cursor WHERE ${match}`,
    key,
  );
  const jobs = await pool.query(
    `SELECT event_id,state,attempts,epoch,handler_version FROM fusion_app.job
    WHERE ${match} ORDER BY block_number,event_id`,
    key,
  );
  const effects = await pool.query(
    `SELECT vault,source_event_id,name,symbol FROM fusion_app.canonical_token_enrichment
    WHERE scope_id=$1 AND generation_id=$2 ORDER BY block_number`,
    key,
  );
  return {
    cursor: z
      .object({
        through_block: z.string(),
        through_hash: z.string(),
        partial_block: z.null(),
        version: z.string(),
        epoch: z.string(),
      })
      .optional()
      .parse(cursor.rows[0]),
    jobs: z
      .array(
        z.object({
          event_id: z.string(),
          state: z.string(),
          attempts: z.number(),
          epoch: z.string(),
          handler_version: z.literal(1),
        }),
      )
      .parse(jobs.rows),
    effects: z
      .array(z.object({ vault: z.string(), source_event_id: z.string(), name: z.string(), symbol: z.string() }))
      .parse(effects.rows),
    count: jobs.rows.length,
  };
}
export function verifyEffects(snapshot: Awaited<ReturnType<typeof progress>>, creations: Creation[]) {
  assert.deepEqual(
    snapshot.effects,
    creations.map(({ vault, eventId }) => ({ vault, source_event_id: eventId, name: "Stock Basket", symbol: "STOK" })),
  );
  assert.deepEqual(
    snapshot.jobs.filter((j) => j.state !== "cancelled").map((j) => [j.event_id, j.state]),
    creations.map(({ eventId }) => [eventId, "completed"]),
  );
}
export async function recordEvidence(pool: Pool) {
  const directory = "test-results/indexer-migration";
  await mkdir(directory, { recursive: true });
  const version = async (name: string) =>
    z.object({ version: z.string() }).parse(JSON.parse(await readFile(`node_modules/${name}/package.json`, "utf8")))
      .version;
  const postgres = z.object({ server_version: z.string() }).parse((await pool.query("SHOW server_version")).rows[0]);
  const versions = {
    postgres: postgres.server_version,
    anvil: execFileSync("anvil", ["--version"], { encoding: "utf8" }).split("\n")[0],
    node: process.version,
    ponder: await version("ponder"),
    client: await version("@ponder/client"),
    viem: await version("viem"),
  };
  assert.match(versions.postgres, /^16\./);
  assert.equal(versions.ponder, "0.18.10");
  assert.equal(versions.client, "0.18.10");
  const evidence: Record<string, unknown> = {
    commands: [
      "docker --host=unix:///var/run/docker.sock pull postgres:16-bookworm",
      "npm run compile",
      "npm run test:indexer:integration",
    ],
    versions,
    scopeId,
    chainId: 31337,
  };
  return async (label: string, details: unknown) => {
    evidence[label] = details;
    const json = JSON.stringify(evidence, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
    assert.doesNotMatch(json, /postgres(?:ql)?:\/\/|lease_token|password/i);
    await writeFile(`${directory}/recovery.json`, json + "\n");
    console.log("Verified", label);
  };
}
