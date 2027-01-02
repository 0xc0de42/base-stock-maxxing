import { err, none, ok, some, type AssetRow, type BasketSnapshot } from "@fusion/catalog-contracts";
import type { BlockRef } from "../../../packages/fusion-read/src/types.js";
import { applyBasketHistory, sampleMarks } from "../assets/basketPerformance.js";
import type { FusionCollection } from "../assets/fusion.js";
import { projectFusion } from "../assets/fusionProjection.js";
import { inlineImage } from "../assets/images.js";
import type { RegistrationPosition } from "../assets/registry.js";
import { linkParents, sum, valueVault, type Fraction } from "../assets/spotBacking.js";
import { readFees } from "./basketFees.js";
import { readCatalogSummary } from "./catalogSummary.js";
import { transaction } from "./database.js";
import { indexedExecution, type IndexedContext } from "./features.js";
import { label, readHoldings, type Spot } from "./holdings.js";
import { readSamples } from "./marks.js";
import type { Outcome } from "./model.js";
import { snapshot, type Registry } from "./registry.js";
import { launchHistory, readVolume } from "./volume.js";

export function projectDeposits(
  ctx: Pick<IndexedContext, "fork">,
  block: BlockRef,
  registry: Registry,
  markets: ReadonlyMap<string, Spot>,
): FusionCollection {
  const execution = indexedExecution(ctx);
  const fetchedAtMs = Date.now();
  const rows: AssetRow[] = [];
  const valuations = new Map<string, Fraction>();
  const direct: Fraction[] = [];
  const registrationPositions = new Map<string, RegistrationPosition>();
  const baskets = new Map<string, { name: string; basket: BasketSnapshot }>();
  const ref = { number: String(block.number), hash: block.hash };
  let enumeration: FusionCollection["enumeration"] = "complete";
  for (const entry of registry.deposits) {
    const { vault: address, creator, factory, name, symbol } = entry.value;
    const market = markets.get(address);
    const value = market && valueVault(market, markets, ref);
    const basket = value?.basket;
    const precise = value?.total;
    const total = market?.positions.length ?? 1;
    const valued = basket && value ? value.valued : 0;
    const row = projectFusion({
      address,
      creator,
      block,
      execution,
      fetchedAtMs,
      deploymentId: ctx.fork.factory,
      name: label(name, address, 256),
      symbol: label(symbol, address, 64),
      supply: market?.supply,
      image: market?.metadata ? inlineImage(market.metadata, ctx.fork.chainId) : none(),
      backing: { precise, total, valued, amount: precise ? precise.n / precise.d : 0n },
    });
    row.metadata.createdAtMs = entry.createdAtMs;
    const { blockNumber, transactionIndex, logIndex } = entry;
    registrationPositions.set(address, { blockNumber, transactionIndex, logIndex });
    if (row.extension.kind === "fusion") {
      row.extension.factory = factory;
      if (basket) {
        row.extension.basket = basket;
        baskets.set(address, { name: row.metadata.name, basket });
      }
    }
    if (market?.holders !== null && market?.holders !== undefined) {
      row.holders = {
        status: "available",
        value: { count: String(market.holders), methodology: "positive-balance-addresses" },
        context: {
          source: "fusion",
          fetchedAtMs,
          measuredAtMs: some(block.timestamp * 1000),
          block: some(ref),
          derivation: {
            kind: "derived",
            method: "positive-share-balances",
            inputs: [address + ":Transfer:" + block.hash],
          },
        },
      };
    }
    if (value) direct.push(value.direct);
    if (precise && valued === total && market?.supply !== undefined) valuations.set(address, precise);
    else enumeration = "partial";
    rows.push(row);
  }
  linkParents(baskets);
  return {
    rows,
    execution,
    enumeration,
    fetchedAtMs,
    checkpoint: block,
    valuations,
    directBacking: sum(direct),
    registrationPositions,
  };
}

function withNative(
  ctx: IndexedContext,
  registry: Registry,
  deposits: FusionCollection,
  block: BlockRef,
): Outcome<FusionCollection> {
  if (!registry.native.length) return ok(deposits);
  // Native shares have a distinct token and vault. Mint-time outstanding
  // supply is not a live balance, and these are never V5 picker candidates.
  const positions = new Map(deposits.registrationPositions);
  const rows = [...deposits.rows];
  for (const { value, createdAtMs, blockNumber, transactionIndex, logIndex } of registry.native) {
    const { token, factory, creator } = value;
    if (positions.has(token)) return err({ code: "COVERAGE_GAP" });
    const row = projectFusion({
      address: token,
      name: token,
      symbol: token,
      creator,
      block,
      execution: deposits.execution,
      fetchedAtMs: deposits.fetchedAtMs,
      deploymentId: ctx.fork.factory,
      backing: { amount: 0n, valued: 0, total: 1 },
    });
    if (row.extension.kind === "fusion") row.extension.factory = factory;
    row.metadata.createdAtMs = createdAtMs;
    positions.set(token, { blockNumber, transactionIndex, logIndex });
    rows.push(row);
  }
  return ok({ ...deposits, rows, registrationPositions: positions, enumeration: "partial" });
}

/** The registry, rolling projections, history and exact observation hash
 * must agree in one repeatable-read snapshot, including on an idle fork. */
export function indexedBaskets(ctx: IndexedContext): Promise<Outcome<FusionCollection>> {
  const { store, blockNumber: number, blockHash: hash, blockTimestamp: timestamp } = ctx;
  const block = { number, hash, timestamp };
  return transaction(store, async (db) => {
    const head = await db.query(
      `
      SELECT 1 FROM chain_ops.active_head h JOIN chain_v1.stream_head s USING (scope_id,generation_id)
      WHERE h.scope_id=$1 AND h.generation_id=$2 AND h.runtime_generation=$3 AND h.manifest_hash=$4
        AND h.block_number=$5 AND h.block_hash=$6 AND h.block_timestamp=$7 AND h.factory=$8 AND h.executor=$9
        AND s.stream_id='local' AND s.through_block=h.block_number AND s.through_hash=h.block_hash`,
      [
        store.scopeId,
        store.generationId,
        ctx.runtime.generation,
        ctx.manifestHash,
        number,
        hash,
        timestamp,
        ctx.fork.factory,
        ctx.fork.executor,
      ],
    );
    if (head.rowCount !== 1) return err({ code: "HEAD_UNAVAILABLE" });
    const target = BigInt(number);
    const selected = await snapshot(db, store, { block: target, hash });
    if (selected.kind === "error") return selected;
    if (selected.value.timestamp !== timestamp) return err({ code: "INVALID_HEAD" });
    const { registry } = selected.value;
    const markets = await readHoldings(db, ctx, block, registry, "live");
    if (markets.kind === "error") return markets;
    const collection = projectDeposits(ctx, block, registry, markets.value);
    const fees = await readFees(db, store);
    if (fees.kind === "error") return fees;
    collection.vaultFees = fees.value;
    const legacy =
      ctx.runtime.manifest.executionVersion === 5
        ? ctx.runtime.manifest.previousIndexDeployment?.contracts.factory.toLowerCase()
        : undefined;
    if (registry.deposits.some(({ value }) => value.factory !== legacy && !fees.value.has(value.vault)))
      collection.enumeration = "partial";

    const ledger = await readVolume(db, store, target, selected.value);
    const live = sampleMarks(collection).filter((mark) => mark.backing.kind === "some");
    const summaries = await readCatalogSummary(db, store, block, new Set(live.map((mark) => mark.address)));
    const marks = await readSamples(
      db,
      store,
      target,
      registry.deposits.map((entry) => entry.value.vault).filter((vault) => !summaries.has(vault)),
    );
    if (ledger.kind === "error" || marks.kind === "error") collection.enumeration = "partial";
    // A new price can arrive before its asynchronous valuation pass. Serve
    // that same sample immediately, without writing on behalf of a request.
    const series = marks.kind === "ok" ? marks.value : [];
    const complete = new Set(
      series
        .filter(({ mark }) => mark.basket.block.hash === hash && mark.backing.kind === "some")
        .map(({ mark }) => mark.address),
    );
    for (const mark of live)
      if (!summaries.has(mark.address) && !complete.has(mark.address)) series.push({ mark, atMs: timestamp * 1000 });
    const result = applyBasketHistory(
      collection,
      ledger.kind === "ok" ? ledger.value : { launches: launchHistory(registry) },
      series,
      summaries,
    );
    return result.kind === "error" ? result : withNative(ctx, registry, result.value, block);
  });
}
