import assert from "node:assert/strict";
import { test } from "node:test";
import { none, ok, some, nestedCatalogResponseSchema, assetRowSchema, type AssetRow } from "@fusion/catalog-contracts";
import { Client, Pool } from "pg";
import { toHex, type Address } from "viem";
import { indexedNested } from "../../backend/src/indexing/nested.js";
import { indexedBaskets } from "../../backend/src/indexing/baskets.js";
import { readCatalogSummary, refreshCatalogSummary } from "../../backend/src/indexing/catalogSummary.js";
import { commitPage, reconcileCursor } from "../../backend/src/indexing/cursor.js";
import type { IndexedContext } from "../../backend/src/indexing/features.js";
import { valueSample } from "../../backend/src/indexing/valuation.js";
import { catalogPage } from "../../backend/src/assets/nestedPage.js";
import { usdc } from "../../backend/src/assets/spotBacking.js";
import { publicRuntime } from "../../packages/fusion-read/src/publicRuntime.js";
import { parseReaderConfig } from "../../packages/indexer/reader/manifest.js";
import { readerStore } from "../../packages/indexer/reader/store.js";
import { usdc as quote } from "../../packages/indexer/reader/route-policy.js";
import { contractAddress } from "../../packages/indexer/src/sources.js";
import { requireOk } from "../../scripts/indexer/local.mjs";
import { startPostgres } from "../../scripts/indexer/postgres.mjs";
import { createChainTables } from "../helpers/indexer-tables.mjs";
import {
  active,
  buyer,
  child,
  digest,
  factoryOf,
  key,
  launch,
  legacy,
  native,
  older,
  parent,
  populate,
  previous,
  scope,
  separate,
  start,
  supply,
  token,
  v2,
} from "../helpers/indexer-history.mjs";

const executor = toHex(100, { size: 20 });
const implementation = toHex(101, { size: 20 });
const held = toHex(102, { size: 20 });
const stock = toHex(103, { size: 20 });
const deployment = (factory: string) => ({
  schemaVersion: 1,
  chainId: 31337,
  deploymentBlock: 2,
  settlementToken: quote,
  issuanceModel: factory === v2 ? "deposit" : "clanker-vault",
  executionVersion: factory === v2 ? 2 : 5,
  contracts: { factory, executor, implementation },
});
const runtime = requireOk(
  publicRuntime(
    { chainId: 8453, blockNumber: 1, blockHash: digest(1) },
    {
      ...deployment(active),
      routePolicyVersion: 1,
      preview: toHex(104, { size: 20 }),
      previousVaultDeployments: [deployment(previous)],
      previousIndexDeployment: deployment(v2),
    },
  ),
);
const address = (value: string): Address => contractAddress.parse(value);
const inventory = [
  { vault: child, asset: stock, amount: 3n, cash: 1n },
  { vault: parent, asset: address(child), amount: supply / 4n, cash: 0n },
  { vault: older, asset: held, amount: 2n, cash: 0n },
  { vault: legacy, asset: quote, amount: 5_000_000n, cash: null },
];
function row(rows: AssetRow[], address: string) {
  const entry = rows.find((item) => item.identity.address === address);
  assert.ok(entry);
  return assetRowSchema.parse(entry);
}
function extension(rows: AssetRow[], address: string) {
  const result = row(rows, address).extension;
  assert.equal(result.kind, "fusion");
  return result;
}

test("the indexed API values current, prior, nested and out-of-window collateral at one verified hash", async (t) => {
  const pg = requireOk(await startPostgres());
  const ponder = new Client({ connectionString: pg.urls.ponder });
  const pool = new Pool({ connectionString: pg.urls.fusion });
  const reader = new Pool({ connectionString: pg.urls.chain_reader });
  t.after(async () => {
    try {
      await Promise.all([ponder.end(), pool.end(), reader.end()]);
    } finally {
      requireOk(await pg.stop());
    }
  });
  await ponder.connect();
  await createChainTables(ponder, "ponder_g4");
  const store = { ...scope, pool, signal: new AbortController().signal };
  const config = requireOk(
    parseReaderConfig({
      CHAIN_SCOPE_ID: scope.scopeId,
      INDEX_GENERATION_ID: scope.generationId,
      DATABASE_URL: pg.urls.chain_reader,
      EXPECTED_CHAIN_ID: "31337",
      CHAIN_READER_RPC_URL: "http://127.0.0.1:8545",
      FUSION_VALUATION_INTERVAL_MS: "60000",
      CHAIN_READER_MANIFEST: JSON.stringify({
        profile: "demo",
        pin: { blockHash: digest(1), blockNumber: 1, instance: digest(10) },
        runtimeGeneration: runtime.generation,
        multicallCodeHash: digest(89),
        settlementCodeHash: digest(90),
        sources: [active, previous, v2].map((factory) => {
          const { schemaVersion, ...item } = deployment(factory);
          return {
            ...item,
            anchorHash: digest(2),
            codeHashes: { factory: digest(80), executor: digest(81), implementation: digest(82) },
            ...(factory === active && { routePolicyVersion: 1 }),
          };
        }),
      }),
    }),
  );
  const evidence = readerStore(config, reader);
  function context(height: number): IndexedContext {
    return {
      store,
      runtime,
      manifestHash: config.manifestHash,
      blockNumber: height,
      blockTimestamp: start + (height - 2) * 3600,
      blockHash: digest(height),
      fork: {
        profile: "demo",
        scopeId: scope.scopeId,
        generationId: scope.generationId,
        chainId: 31337,
        pinNumber: 1,
        pinHash: digest(1),
        instanceId: digest(10),
        deploymentHash: digest(2),
        factory: active,
        executor,
        runtimeGeneration: runtime.generation,
        headHash: digest(height),
      },
    };
  }
  for (const factory of [active, previous, v2, native]) {
    const { executionVersion, issuanceModel } = deployment(factory);
    await ponder.query(
      "INSERT INTO ponder_g4.source VALUES ($1,$2,'local',$3,$4,$5,$3,31337,31337,1,1,NULL,$6,'fixture')",
      [
        ...key,
        factory,
        factory === native ? "native" : issuanceModel,
        factory === native ? 2 : executionVersion,
        digest(1),
      ],
    );
    if (factory === native) continue;
    await ponder.query(
      `INSERT INTO ponder_g4.factory_binding VALUES ($1,$2,'local',$3,$4,$5,2,$6,$7,$8,$6,$6,$6,$9,NULL,NULL,NULL)`,
      [...key, factory, executionVersion, quote, digest(2), executor, implementation, factory === active ? 1 : null],
    );
  }
  async function advance(page: Awaited<ReturnType<typeof populate>>) {
    const head = { ...page.target, fromBlock: 1n, revision: page.target.throughBlock };
    const cursor = requireOk(await reconcileCursor(store, head, async () => ok(head)));
    requireOk(await commitPage(store, cursor, page));
  }
  const first = await populate(ponder, 1, start - 3600, []);
  requireOk(
    await pg.publish({
      scopeId: scope.scopeId,
      generationId: scope.generationId,
      schema: "ponder_g4",
      throughBlock: 1n,
      throughHash: digest(1),
    }),
  );
  await advance(first);
  const second = await populate(ponder, 2, start, [
    launch(child, 10_000_000),
    launch(parent, 20_000_000),
    launch(older, 3_000_000),
    launch(legacy, 5_000_000),
    [["PortfolioLaunched", separate, buyer, 100]],
  ]);
  await advance(second);
  for (const [index, { vault, asset, amount, cash }] of inventory.entries()) {
    const factory = factoryOf(vault);
    const version = deployment(factory).executionVersion;
    const launch = second.logs.find((log) => log.kind === "Deposited" && log.emitter === vault);
    assert.ok(launch);
    const id = launch.eventId;
    const metadata =
      "data:application/json," + encodeURIComponent(JSON.stringify({ image: "https://example.org/basket.png" }));
    await ponder.query("UPDATE ponder_g4.portfolio SET name='Portfolio',symbol='BKT' WHERE vault=$1", [vault]);
    await ponder.query(
      `INSERT INTO ponder_g4.vault_binding
      SELECT scope_id,generation_id,stream_id,source_id,$2,$3,2,$4,vault,creation_event_id,$5,ARRAY[$6::text],$7,$8,$8,$9
      FROM ponder_g4.portfolio WHERE vault=$1`,
      [
        vault,
        version,
        quote,
        digest(2),
        implementation,
        asset,
        metadata,
        version === 5 ? 2_000_000 : null,
        version === 5 ? 2000 : null,
      ],
    );
    await ponder.query("INSERT INTO ponder_g4.vault_state VALUES ($1,$2,'local',$3,$4,false,$5,$6)", [
      ...key,
      vault,
      supply,
      cash,
      id,
    ]);
    await ponder.query("INSERT INTO ponder_g4.vault_asset VALUES ($1,$2,'local',$3,0,$4,$5,$6,$7)", [
      ...key,
      vault,
      asset,
      vault === parent ? child : null,
      amount,
      id,
    ]);
    await ponder.query("INSERT INTO ponder_g4.position VALUES ($1,$2,'local',$3,$4,$5,$6),($1,$2,'local',$3,$7,0,$6)", [
      ...key,
      vault,
      buyer,
      supply,
      id,
      separate,
    ]);
    if (vault === child) {
      await ponder.query("UPDATE ponder_g4.position SET balance=balance-$1 WHERE vault=$2 AND holder=$3", [
        supply / 4n + 1n,
        child,
        buyer,
      ]);
      await ponder.query("INSERT INTO ponder_g4.position VALUES ($1,$2,'local',$3,$4,$5,$6)", [
        ...key,
        child,
        parent,
        supply / 4n + 1n,
        id,
      ]);
    }
    if (version === 2) continue;
    const escrow = toHex(200 + index, { size: 20 });
    await ponder.query(
      `INSERT INTO ponder_g4.fee_escrow
      SELECT scope_id,generation_id,stream_id,source_id,5,$2,2,$3,$4,vault,creation_event_id,$5,$5,$5
      FROM ponder_g4.portfolio WHERE vault=$1`,
      [vault, quote, digest(2), escrow, buyer],
    );
    await ponder.query("INSERT INTO ponder_g4.fee_charge VALUES ($1,$2,'local',$3,$4,$5,true,100,11,3,7,1)", [
      ...key,
      vault,
      id,
      buyer,
    ]);
    await ponder.query("INSERT INTO ponder_g4.fee_balance VALUES ($1,$2,'local',$3,$4,$5,10,5,5,$6)", [
      ...key,
      escrow,
      buyer,
      quote,
      id,
    ]);
  }
  async function observe(height: number, withPrice: boolean) {
    const head = { number: BigInt(height), hash: digest(height), timestamp: BigInt(context(height).blockTimestamp) };
    requireOk(await evidence.publish(head, new Date()));
    const { queries } = requireOk(await evidence.vaults(none()));
    const readings = queries.map((query) => {
      const item = inventory.find(({ vault }) => vault === query.asset);
      assert.ok(item);
      const raw =
        query.method === "totalSupply"
          ? supply
          : query.method === "collateralBalance"
            ? item.amount
            : query.method === "cashBalance"
              ? item.cash
              : 0n;
      assert.notEqual(raw, null);
      return { query, source: query.asset, value: ok(BigInt(String(raw))) };
    });
    requireOk(
      await evidence.save(
        head,
        readings,
        withPrice
          ? [
              {
                vault: address(child),
                asset: stock,
                factory: address(active),
                executor,
                method: "aerodrome",
                version: 5,
                registration: null,
                numerator: height === 2 ? 10_000_000n : 20_000_000n,
                denominator: 3n,
              },
              {
                vault: address(older),
                asset: held,
                factory: address(previous),
                executor,
                method: "v4",
                version: 5,
                registration: null,
                numerator: 2_000_000n,
                denominator: 1n,
              },
            ]
          : [],
      ),
    );
  }
  await t.test(
    "missing prices withhold NAV but preserve balances, positive holders, ownership links, fees and settled volume",
    async () => {
      await observe(2, false);
      const result = requireOk(await indexedBaskets(context(2)));
      assert.equal(result.enumeration, "partial");
      assert.equal(result.rows.length, 5);
      assert.equal(result.platformVolume24hUsdc, "38.0");
      assert.equal(result.vaultFees?.get(child)?.creatorEarnings, 7n);
      assert.deepEqual(result.vaultFees?.get(child)?.balances.get(buyer), {
        credited: 10n,
        claimed: 5n,
        outstanding: 5n,
      });
      assert.equal(result.vaultFees?.has(legacy), false);
      const e = extension(result.rows, child);
      assert.deepEqual(
        e.basket?.holdings.map((h) => h.quantity),
        [some("3"), some("1")],
      );
      assert.deepEqual(e.basket?.parents[0].ownershipPercent, some("25.0"));
      const partial = row(result.rows, child);
      assert.equal(partial.valuation.primary.status, "unavailable");
      assert.ok(partial.holders.status === "available" && partial.holders.value.count === "2");
      assert.equal(extension(result.rows, parent).basket?.composition, "nested");
      assert.equal(extension(result.rows, legacy).factory, v2);
      assert.equal(extension(result.rows, older).basket?.holdings[0].address, held);
      assert.equal(extension(result.rows, token).factory, native);
      assert.equal(row(result.rows, token).supplyValue.status, "unavailable");
      assert.equal(result.registrationPositions?.get(child)?.blockNumber, 2);
      assert.equal(requireOk(await valueSample(context(2))), true);
      assert.equal(requireOk(await valueSample(context(2))), false);
      const block = { number: 2, hash: digest(2), timestamp: start };
      assert.equal(requireOk(await refreshCatalogSummary(store, block)), 4);
      assert.equal(requireOk(await refreshCatalogSummary(store, block)), 0);
      const warm = requireOk(await indexedBaskets(context(2)));
      assert.equal(warm.enumeration, "partial");
      assert.equal(row(warm.rows, child).valuation.primary.status, "unavailable");
    },
  );
  await t.test(
    "a late observation before indexing is reused for history without copying the rolling projection",
    async () => {
      await observe(2, true);
      const live = requireOk(await indexedBaskets(context(2)));
      assert.equal(extension(live.rows, child).history?.points.length, 1);
      await observe(3, true);
      assert.equal((await indexedBaskets(context(3))).kind, "error");
      assert.equal((await pool.query("SELECT * FROM chain_ops.pending_valuation")).rowCount, 1);
      await advance(await populate(ponder, 3, start + 3600, []));
      assert.equal(requireOk(await valueSample(context(3))), true);
      assert.equal(requireOk(await valueSample(context(3))), true);
      assert.equal(requireOk(await valueSample(context(3))), false);
      const result = requireOk(await indexedBaskets(context(3)));
      const current = result.valuations?.get(parent);
      assert.ok(current && result.directBacking);
      assert.equal(usdc(current), "5.00000025");
      assert.equal(usdc(result.directBacking), "29.000001");
      assert.deepEqual(result.valuations?.get(older), { n: 4_000_000n, d: 1n });
      const e = extension(result.rows, child);
      assert.equal(e.history?.sinceLaunch.status, "available");
      assert.deepEqual(
        e.history?.points.map((p) => p.navPerShareUsdc),
        ["0.10000001", "0.20000001"],
      );
      assert.equal(row(result.rows, child).returns["1h"].status, "available");
      const page = catalogPage(
        {
          kind: "picker",
          factory: active,
          search: "",
          selected: [],
          limit: 10,
          offset: 0,
          composition: "all",
          draftKey: "draft",
        },
        result,
        new Map([[child, "eligible"]]),
        new Set(),
      );
      assert.equal(page.status, 200);
      assert.equal((await pool.query("SELECT * FROM fusion_app.valuation_mark WHERE complete")).rowCount, 8);
      await assert.rejects(pool.query("SELECT * FROM chain_ops.basket_price"), { code: "42501" });
      await assert.rejects(reader.query("UPDATE fusion_app.valuation_mark SET complete=false"), { code: "42501" });
    },
  );
  await t.test("summaries match canonical history, reject other heads and refresh only a corrected vault", async () => {
    const block = { number: 3, hash: digest(3), timestamp: start + 3600 };
    const read = async () => {
      const current = requireOk(await indexedBaskets(context(3)));
      const history = extension(current.rows, child).history;
      const hour = row(current.rows, child).returns["1h"];
      assert.ok(history && hour.status === "available");
      assert.equal(hour.context.fetchedAtMs, current.fetchedAtMs);
      return {
        points: history.points,
        change: hour.value,
        inputs: hour.context.derivation,
      };
    };
    const cold = await read();
    assert.equal(requireOk(await refreshCatalogSummary(store, block)), 4);
    assert.equal(requireOk(await refreshCatalogSummary(store, block)), 0);
    const db = await pool.connect();
    try {
      assert.equal((await readCatalogSummary(db, store, block, new Set())).size, 4);
      assert.equal((await readCatalogSummary(db, store, { ...block, hash: digest(4) }, new Set())).size, 0);
      assert.equal((await readCatalogSummary(db, { ...scope, generationId: "other" }, block, new Set())).size, 0);
    } finally {
      db.release();
    }
    await assert.rejects(reader.query("SELECT * FROM fusion_app.catalog_summary"), { code: "42501" });
    assert.deepEqual(await read(), cold);
    const adjust = async (factor: number) =>
      pool.query(
        "UPDATE fusion_app.valuation_mark SET numerator=trunc(numerator*$2) WHERE vault=$1 AND block_number=2",
        [child, factor],
      );
    await adjust(1);
    assert.equal(requireOk(await refreshCatalogSummary(store, block)), 0);
    await adjust(2);
    const corrected = await read();
    assert.notDeepEqual(corrected.change, cold.change);
    assert.equal(requireOk(await refreshCatalogSummary(store, block)), 1);
    assert.deepEqual(await read(), corrected);
    await adjust(0.5);
    assert.deepEqual(await read(), cold);
    assert.equal(requireOk(await refreshCatalogSummary(store, block)), 1);
  });
  await t.test("partial pricing does not make a stock a child or admit an earlier factory's vault", async () => {
    await ponder.query("UPDATE ponder_g4.source SET anchor_hash=$1,deployment_block=2 WHERE source_id=$2", [
      digest(2),
      active,
    ]);
    await ponder.query(
      "UPDATE ponder_g4.factory_binding SET fork_instance=$1,pin_block=1,pin_hash=$2 WHERE source_id=$3",
      [digest(10), digest(1), active],
    );
    await ponder.query(
      `INSERT INTO ponder_g4.source VALUES ($1,$2,'local',$3,'local-executor',1,$3,31337,31337,2,2,NULL,$4,'local-executor-v1')`,
      [...key, executor, digest(2)],
    );
    await ponder.query(
      "UPDATE ponder_g4.checkpoint SET source_counts=source_counts || $1::jsonb WHERE through_block>=2",
      [{ [executor]: 0 }],
    );
    const reply = await indexedNested({ ...context(3), catalog: store }, "catalog", {
      kind: "picker",
      factory: active,
      search: "missing",
      selected: [stock, older, parent],
      limit: 10,
      offset: 0,
      composition: "all",
      draftKey: "test",
    });
    assert.equal(reply.status, 200);
    const page = nestedCatalogResponseSchema.parse(reply.body);
    assert.deepEqual(
      page.selected.map((item) => item.reason),
      ["eligible", "unknown", "nested"],
    );
    assert.equal(page.coverage, "partial");
  });
  await t.test(
    "a missing contribution leaves partial history and a substituted hash invalidates the entire read",
    async () => {
      await pool.query("DELETE FROM fusion_app.trade_contribution WHERE vault=$1", [child]);
      const result = requireOk(await indexedBaskets(context(3)));
      assert.equal(result.platformVolume24hUsdc, undefined);
      assert.equal(row(result.rows, child).volume24h.status, "unavailable");
      assert.equal(extension(result.rows, child).history?.points.length, 2);
      await ponder.query("UPDATE ponder_g4.stream_head SET through_hash=$1", [digest(47)]);
      assert.equal((await indexedBaskets(context(3))).kind, "error");
    },
  );
});
