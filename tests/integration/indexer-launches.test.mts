import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { JsonRpcProvider, keccak256, toBeHex, toQuantity } from "ethers";
import { Pool } from "pg";
import { z } from "zod";
import { localVerifier } from "../../packages/catalog-contracts/src/fork-operations.js";
import { scheduleRoutes } from "../../backend/src/indexing/routes/jobs.js";
import { readerStore } from "../../packages/indexer/reader/store.js";
import { parseReaderConfig } from "../../packages/indexer/reader/manifest.js";
import { discoverTrending } from "../../packages/indexer/reader/trending.js";
import { blockHash, forkPin, localSources } from "../../packages/indexer/src/sources.js";
import { host, requireOk, startLoopbackFork, startPonder, until } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { deployWalletForkFixture } from "../../scripts/indexer/wallet-fixture.mjs";
import fixtures from "../unit/catalog/fixtures/clanker-logs.json" with { type: "json" };

const genesisNumber = 73_259_760;
const first = 73_259_762;
const terminal = 73_277_761;
const issued = Array.from({ length: 100 }, (_, i) => toBeHex(1000 + i, 20));

// Emit the historical bytes from the actual allowlisted addresses on the
// disposable upstream. No unlocked account or private key leaves that fixture.
async function seed(upstream: string, dense: boolean) {
  const provider = new JsonRpcProvider(upstream, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  try {
    const genesis = await provider.getBlock("latest");
    assert.ok(genesis?.hash);
    const cutoff = genesis.timestamp + 10;
    const signer = await provider.getSigner();
    async function emit({ topics, address, data }: (typeof fixtures)[number]["log"]) {
      const pushed = topics
        .toReversed()
        .map((topic) => "7f" + topic.slice(2))
        .join("");
      await provider.send("anvil_setCode", [address, "0x365f5f37" + pushed + "365fa" + topics.length + "00"]);
      const mined = await (await signer.sendTransaction({ to: address, data, gasLimit: 200_000 })).wait();
      assert.equal(mined?.logs.length, 1);
      return blockHash.parse(mined.hash);
    }
    await provider.send("evm_setNextBlockTimestamp", [cutoff]);
    const historical = await emit(fixtures[0].log);
    await provider.send("evm_setNextBlockTimestamp", [cutoff + 1]);
    if (dense) {
      for (const { version, log } of fixtures) {
        const data = version === "v0" ? log.data.replace("746f6b656e626f74", "ff6f6b656e626f74") : log.data;
        await emit({ ...log, data });
      }
      // Isolate a round result count so the capped-range path must split
      // all the way down to independently checked block receipts.
      await provider.send("anvil_mine", ["0x10", "0x0"]);
      const { address, topics, data } = fixtures[7].log;
      const code = issued
        .map(
          (token) =>
            topics
              .with(1, toBeHex(token, 32))
              .toReversed()
              .map((topic) => "7f" + topic.slice(2))
              .join("") + "365fa4",
        )
        .join("");
      await provider.send("anvil_setCode", [address, "0x365f5f37" + code + "00"]);
      const receipt = await (await signer.sendTransaction({ to: address, data, gasLimit: 2_000_000 })).wait();
      assert.equal(receipt?.logs.length, issued.length);
    } else await provider.send("anvil_mine", ["0x1"]);
    const current = await provider.getBlockNumber();
    await provider.send("anvil_mine", [toQuantity(terminal - current - 1), "0x0"]);
    await provider.send("evm_setNextBlockTimestamp", [cutoff + 3600]);
    return { cutoff, upstream, hash: genesis.hash, historical };
  } finally {
    provider.destroy();
  }
}

async function archive({ cutoff, upstream, hash }: Awaited<ReturnType<typeof seed>>) {
  const filters: { address: string[]; topics: string[][]; fromBlock: string; toBlock: string }[] = [];
  let calls = 0;
  let omitFirst = false;
  const listening = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const { method, params, id } = z
      .object({ method: z.string(), params: z.array(z.unknown()), id: z.int() })
      .parse(JSON.parse(raw.toString()));
    calls++;
    if (method === "eth_getLogs") {
      const filter = z
        .object({
          address: z.array(z.string()),
          topics: z.array(z.array(z.string())),
          fromBlock: z.string(),
          toBlock: z.string(),
        })
        .parse(params[0]);
      filters.push(filter);
    }
    const height = Number(params[0]);
    // The node was born at the first excluded block's parent. Only header
    // probes from the binary search need a synthetic prior history.
    if (method === "eth_getBlockByNumber" && height <= genesisNumber) {
      const result = {
        number: toQuantity(height),
        hash: height === genesisNumber ? hash : toBeHex(height, 32),
        parentHash: toBeHex(height - 1, 32),
        timestamp: toQuantity(cutoff - 10 - (genesisNumber - height)),
      };
      response.end(JSON.stringify({ id, jsonrpc: "2.0", result }));
      return;
    }
    const forwarded = await fetch(upstream, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    if (method === "eth_getLogs" && omitFirst) {
      const payload = z
        .object({ id: z.int(), jsonrpc: z.literal("2.0"), result: z.array(z.looseObject({ blockNumber: z.string() })) })
        .parse(await forwarded.json());
      response.end(
        JSON.stringify({ ...payload, result: payload.result.filter((log) => Number(log.blockNumber) !== first) }),
      );
    } else response.end(await forwarded.text());
  }).listen(0, host);
  await once(listening, "listening");
  const socket = listening.address();
  assert.ok(socket && typeof socket === "object");
  return {
    url: `http://${host}:${socket.port}`,
    filters,
    get calls() {
      return calls;
    },
    omitFirstLog() {
      omitFirst = true;
    },
    async close() {
      listening.close();
      await once(listening, "close");
    },
  };
}

for (const dense of [true, false])
  test(`bounded Base + live local, ${dense ? "all launch ABIs" : "complete empty hour"}`, async (t) => {
    let seeded: Awaited<ReturnType<typeof seed>> | undefined;
    const fork = await startLoopbackFork({
      genesisNumber,
      pruneHistory: true,
      prepare: async (upstream) => {
        seeded = await seed(upstream, dense);
      },
    });
    t.after(() => fork.stop());
    assert.ok(seeded);
    assert.equal(fork.pin.blockNumber, terminal);
    const endpoint = await archive(seeded);
    t.after(() => endpoint.close());
    const provider = new JsonRpcProvider(fork.rpc, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
    t.after(() => provider.destroy());
    const { contracts, receipts, settlementToken, routePolicyVersion } = await deployWalletForkFixture(provider);
    const { instanceId } = z.object({ instanceId: blockHash }).parse(await provider.send("anvil_metadata", []));
    const pin = forkPin.parse({
      blockNumber: fork.pin.blockNumber,
      blockHash: fork.pin.blockHash,
      instance: instanceId,
    });
    const codeHash = async (address: string) => keccak256(await provider.getCode(address));
    const sources = localSources.parse([
      {
        chainId: 31337,
        contracts,
        issuanceModel: "clanker-vault",
        executionVersion: 5,
        routePolicyVersion,
        settlementToken,
        deploymentBlock: receipts[0].blockNumber,
        anchorHash: receipts[0].blockHash,
        codeHashes: {
          executor: await codeHash(contracts.executor),
          factory: await codeHash(contracts.factory),
          implementation: await codeHash(contracts.implementation),
        },
        executorDeployment: {
          deploymentBlock: receipts[1].blockNumber,
          anchorHash: receipts[1].blockHash,
          verifier: localVerifier,
        },
      },
    ]);
    const pg = requireOk(await startPostgres());
    const db = new Pool({ connectionString: pg.urls.fusion });
    const owner = new Pool({ connectionString: pg.urls.ponder });
    const reader = new Pool({ connectionString: pg.urls.chain_reader });
    t.after(async () => {
      await Promise.all([db.end(), owner.end(), reader.end()]);
      requireOk(await pg.stop());
    });
    const runs = dense ? ["glaunch", "glaunch", "greplay"] : ["gempty"];
    let identities: unknown[] | undefined;
    for (const [index, generation] of runs.entries()) {
      const started = Date.now();
      const head = await provider.getBlock("latest");
      assert.ok(head?.hash);
      const before = endpoint.filters.length;
      const service = await startPonder(sources, fork.rpc, pg.urls.ponder, generation, undefined, pin, endpoint);
      try {
        const target = await service.ready(head.hash);
        const localMs = Date.now() - started;
        requireOk(await pg.publish(target));
        await until("complete Base coverage", async () => {
          service.alive();
          return (await db.query("SELECT 1 FROM chain_v1.route_coverage WHERE complete")).rowCount === 1;
        });
        const requests = endpoint.filters.slice(before);
        t.diagnostic(
          JSON.stringify({ generation, localMs, readyMs: Date.now() - started, logRequests: requests.length }),
        );
        assert.deepEqual(
          (
            await db.query(
              `SELECT stream_id,pin_number,pin_hash,from_block,through_block,complete FROM chain_v1.route_coverage`,
            )
          ).rows,
          [
            {
              stream_id: "base",
              pin_number: String(terminal),
              pin_hash: pin.blockHash,
              from_block: String(first),
              through_block: String(terminal),
              complete: true,
            },
          ],
        );
        assert.equal((await db.query("SELECT * FROM chain_v1.event_log WHERE stream_id='base'")).rowCount, 0);
        assert.equal((await db.query("SELECT * FROM chain_v1.stream_head")).rowCount, 1);
        const result = await db.query(
          `SELECT event_id,token,name,symbol,pair_type FROM chain_v1.launch_metadata ORDER BY block_timestamp,token`,
        );
        const values = result.rows;
        if (identities) assert.deepEqual(values, identities);
        else identities = values;
        const accepted = fixtures.filter((item) => item.version !== "v3 presale");
        assert.deepEqual(
          values.map((row) => row.token).sort(),
          dense ? [...accepted.map((item) => item.token), ...issued].sort() : [],
        );
        if (dense) {
          const v0 = values.find((row) => row.token === fixtures[0].token);
          assert.equal(v0.name, null);
          assert.equal(v0.symbol, "CLANKER");
          assert.equal(values.find((row) => row.token === fixtures[6].token).pair_type, "WETH");
          assert.equal(values.find((row) => row.token === fixtures[7].token).name, null);
        }
        if (!dense) {
          const config = requireOk(
            parseReaderConfig({
              DATABASE_URL: pg.urls.chain_reader,
              CHAIN_SCOPE_ID: target.scopeId,
              INDEX_GENERATION_ID: generation,
              EXPECTED_CHAIN_ID: "31337",
              CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
              FUSION_VALUATION_INTERVAL_MS: "15000",
              CHAIN_READER_MANIFEST: JSON.stringify({
                profile: "dev",
                sources,
                pin,
                runtimeGeneration: "a".repeat(64),
                settlementCodeHash: await codeHash(settlementToken),
                multicallCodeHash: pin.blockHash,
              }),
            }),
          );
          const transaction = seeded.historical;
          const hints = [fixtures[1].token, fixtures[0].token].map((address) => ({
            address: z.string().parse(address),
            transaction,
          }));
          for (let attempt = 0; attempt < 2; attempt++)
            await discoverTrending(config, reader, hints, new AbortController().signal, (_, init) =>
              fetch(fork.rpc, init),
            );
          requireOk(
            await readerStore(config, reader).publish(
              {
                number: BigInt(head.number),
                hash: blockHash.parse(head.hash),
                timestamp: BigInt(head.timestamp),
              },
              new Date(),
            ),
          );
          const client = await db.connect();
          try {
            assert.equal(await scheduleRoutes(client, config, 10), 1);
            assert.equal(await scheduleRoutes(client, config, 10), 0);
          } finally {
            client.release();
          }
          assert.deepEqual((await db.query("SELECT token,state FROM fusion_app.route_job")).rows, [
            { token: fixtures[0].token, state: "waiting" },
          ]);
          assert.equal((await db.query("SELECT * FROM fusion_app.tradable_clanker")).rowCount, 0);
          assert.deepEqual((await db.query("SELECT token,block_timestamp FROM chain_v1.launch_metadata")).rows, [
            { token: fixtures[0].token, block_timestamp: String(seeded.cutoff) },
          ]);
          assert.deepEqual((await db.query("SELECT from_block,complete FROM chain_v1.route_coverage")).rows, [
            { from_block: String(first), complete: true },
          ]);
        }
        if (index === 0) {
          assert.ok(requests.length >= 1800 && requests.length <= 1840);
          for (const filter of requests) {
            assert.equal(filter.address.length, 8);
            assert.equal(filter.topics[0].length, 6);
            assert.ok(
              Number(filter.fromBlock) >= first &&
                Number(filter.toBlock) <= terminal &&
                Number(filter.toBlock) - Number(filter.fromBlock) < 10,
            );
          }
        } else assert.equal(requests.length, 0);
        const count = endpoint.calls;
        await provider.send("anvil_mine", ["0x1"]);
        const current = await provider.getBlock("latest");
        assert.ok(current?.hash);
        await service.ready(current.hash);
        await wait(1200);
        assert.equal(endpoint.calls, count);
        if (index === runs.length - 1) {
          const schema = "ponder_" + generation;
          const client = await owner.connect();
          try {
            // Emulate a partial prefix, then a gap, on the disposable candidate.
            await client.query("CREATE TEMP TABLE live_query_tables(table_name text PRIMARY KEY)");
            await client.query(
              `UPDATE ${schema}.stream_head h SET through_block=c.through_block,through_hash=c.through_hash
            FROM ${schema}.checkpoint c WHERE c.stream_id='base' AND h.stream_id='base' AND c.through_block=$1`,
              [first + 2000],
            );
            assert.deepEqual((await db.query("SELECT through_block,complete FROM chain_v1.route_coverage")).rows, [
              { through_block: String(first + 2000), complete: false },
            ]);
            await client.query(`DELETE FROM ${schema}.checkpoint WHERE stream_id='base' AND through_block=$1`, [
              first + 1000,
            ]);
          } finally {
            client.release();
          }
          assert.equal((await db.query("SELECT * FROM chain_v1.route_coverage")).rowCount, 0);
          assert.equal((await db.query("SELECT * FROM chain_v1.launch_metadata")).rowCount, 0);
          assert.equal((await db.query("SELECT * FROM chain_v1.stream_head")).rowCount, 1);
        }
      } finally {
        await service.stop();
      }
    }
    if (dense) {
      const changed = await startPonder(sources, fork.rpc, pg.urls.ponder, "glaunch", undefined, pin, {
        url: endpoint.url,
        hours: 2,
      });
      try {
        await changed.failedWith("BASE_WINDOW_MISMATCH");
      } finally {
        await changed.stop();
      }
      endpoint.omitFirstLog();
      const isolated = requireOk(await startPostgres());
      t.after(async () => {
        requireOk(await isolated.stop());
      });
      const service = await startPonder(sources, fork.rpc, isolated.urls.ponder, "gmissing", undefined, pin, endpoint);
      try {
        await service.failedWith("INCOMPLETE_LAUNCH_BLOCK");
        const reader = new Pool({ connectionString: isolated.urls.ponder });
        try {
          assert.equal(
            (await reader.query("SELECT * FROM ponder_gmissing.stream_head WHERE stream_id='base'")).rowCount,
            0,
          );
        } finally {
          await reader.end();
        }
      } finally {
        await service.stop();
      }
    }
  });
