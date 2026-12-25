import { formatUnits, type JsonRpcProvider } from "ethers";
import { z } from "zod";
import { hashSchema, none, some, type AssetRow, type BasketHistory } from "@fusion/catalog-contracts";
import { type DepositDeployment, depositFactories } from "./deployment";
import type { FusionCollection } from "./fusion";
import { accountTrades } from "./basketTrades";
import { readWindows, type Mark, type HistorySource } from "./basketJournal";
import { missing } from "./normalize";
import { scale, usdc, type Fraction } from "./spotBacking";
import { ANVIL_CHAIN_ID } from "../config/constants";
import type { Logger } from "../config/logger";

const method = "stored-route-spot-backing";
function nav(mark: Mark): Fraction | undefined {
  const { supply } = mark.basket;
  if (mark.backing.kind === "none" || supply.kind === "none" || !BigInt(supply.value)) return;
  const { n, d } = mark.backing.value;
  return scale({ n: BigInt(n), d: BigInt(d) }, 10n ** 18n, BigInt(supply.value));
}
function percent(start: Fraction, end: Fraction) {
  const a = start.n * end.d,
    b = end.n * start.d;
  return formatUnits(((b - a) * 100n * 10n ** 18n) / a, 18);
}
type Series = { mark: Mark; atMs: number }[];
function performance(series: Series, isolated: boolean, endMs: number, row: AssetRow) {
  const primary = row.valuation.primary;
  const last = series.at(-1);
  const end = last?.atMs === endMs && primary.status === "available" ? nav(last.mark) : undefined;
  const points: BasketHistory["points"] = [];
  for (const { mark, atMs } of series) {
    const value = nav(mark);
    if (value) points.push({ block: mark.basket.block, atMs, navPerShareUsdc: usdc(value) });
  }
  function change(start?: Series[number]): BasketHistory["sinceLaunch"] {
    if (!start || start.atMs >= endMs) return missing("insufficient-history");
    const base = nav(start.mark);
    if (!base || !end || !last || primary.status !== "available") return missing("incomplete-valuation");
    if (!base.n) return { status: "unavailable", reason: "zero-starting-value" };
    return {
      status: "available",
      context: {
        ...primary.context,
        derivation: { kind: "derived", method, inputs: [start.mark.basket.block.hash, last.mark.basket.block.hash] },
      },
      value: {
        amount: percent(base, end),
        unit: "percentage-points",
        currency: "USDC",
        basis: "nav-per-share",
        valuationMethod: method,
        interval: { startMs: start.atMs, endMs, coverage: "complete" },
      },
    };
  }
  function fixed(windowHours: 1 | 4 | 12 | 24 | 168): AssetRow["returns"]["1h"] {
    const at = endMs - windowHours * 3600000;
    const delta = change(series.findLast((s) => s.atMs <= at && at - s.atMs <= 300000));
    if (delta.status !== "available") return delta.status === "unavailable" ? delta : missing("insufficient-history");
    return {
      ...delta,
      value: { ...delta.value, windowHours, coverage: "complete", interval: some(delta.value.interval) },
    };
  }
  return {
    points,
    sinceLaunch: change(isolated ? series[0] : undefined),
    return7d: fixed(168),
    returns: { "1h": fixed(1), "4h": fixed(4), "12h": fixed(12), "24h": fixed(24) },
  };
}

/** Whose trades to read, from which block, and the file that keeps them. */
interface HistoryScope {
  file: string;
  instance: string;
  factories: string[];
  start: number;
  logger: Logger;
}

export async function collectHistory(
  collection: FusionCollection,
  source: HistorySource,
  { file, instance, factories, start, logger }: HistoryScope,
): Promise<FusionCollection> {
  const head = collection.checkpoint;
  if (!head || head.number < start) return collection;
  const key = JSON.stringify([instance, collection.execution, factories, start]);
  const marks: Mark[] = [];
  for (const row of collection.rows) {
    const e = row.extension,
      address = row.identity.address.toLowerCase();
    if (e.kind !== "fusion" || !e.factory || !e.basket || e.basket.block.hash !== head.hash) continue;
    const value = collection.valuations?.get(address);
    marks.push({
      address,
      factory: e.factory.toLowerCase(),
      basket: e.basket,
      method,
      backing:
        value && e.backing.status === "available" && e.backing.value.coverage === "complete"
          ? some({ n: String(value.n), d: String(value.d) })
          : none(),
    });
  }
  const scan = await readWindows(source, { file, key, start, head, sampled: marks });
  if (scan.kind === "error") {
    if (scan.error.code === "HISTORY_UNAVAILABLE") logger.warn("catalog.history.failed", { error: scan.error.cause });
    return collection;
  }
  const endMs = head.timestamp * 1000;
  const times = new Map(scan.value.flatMap((w) => w.blocks.map((b) => [b.number, b.timestamp * 1000] as const)));
  const ledger = accountTrades(
    scan.value.flatMap((w) => w.logs),
    new Set(factories),
    times,
    endMs,
  );
  if (ledger.kind === "error") return collection;
  const { launches, platform, baskets } = ledger.value;
  // A registered row without its creation log proves this scan is incomplete.
  if (
    collection.rows.some(
      (row) =>
        row.extension.kind !== "fusion" ||
        !row.extension.factory ||
        launches.get(row.identity.address.toLowerCase())?.factory !== row.extension.factory.toLowerCase(),
    )
  )
    return collection;
  const history = new Map<string, Series>();
  for (const w of scan.value)
    for (const mark of w.marks) {
      const launch = launches.get(mark.address);
      if (!launch || launch.factory !== mark.factory || w.head.number < launch.block) continue;
      const series = history.get(mark.address) ?? [];
      const atMs = w.head.timestamp * 1000;
      // Fork restores can advance the height while moving the clock backwards.
      while (series.length && series[series.length - 1].atMs >= atMs) series.pop();
      series.push({ mark, atMs });
      history.set(mark.address, series);
    }
  const rows = collection.rows.map((row): AssetRow => {
    const id = row.identity.address.toLowerCase(),
      e = row.extension;
    const launch = launches.get(id),
      volume = baskets.get(id),
      series = history.get(id) ?? [];
    if (e.kind !== "fusion" || !launch || launch.factory !== e.factory?.toLowerCase() || !volume) return row;
    const supply = series[0]?.mark.basket.supply;
    const isolated =
      launch.isolated &&
      series[0]?.mark.basket.block.number === String(launch.block) &&
      supply.kind === "some" &&
      BigInt(supply.value) === launch.supply;
    const { returns, ...metrics } = performance(series, isolated, endMs, row);
    const money = (v: bigint) => formatUnits(v, 6);
    return {
      ...row,
      returns,
      extension: {
        ...e,
        history: {
          ...metrics,
          volume24h: some({
            directUsdc: money(volume.direct),
            nestedUsdc: money(volume.nested),
            internalUsdc: money(volume.internal),
          }),
        },
      },
      volume24h: {
        status: "available",
        value: {
          amount: money(volume.direct + volume.nested),
          currency: "USDC",
          venues: ["Fusion"],
          interval: { startMs: endMs - 86400000, endMs, coverage: "complete" },
        },
        context: {
          source: "fusion",
          fetchedAtMs: collection.fetchedAtMs,
          measuredAtMs: some(endMs),
          block: some({ number: String(head.number), hash: head.hash }),
          derivation: {
            kind: "derived",
            method: "vault-settlements",
            inputs: ["Deposited.spentQuote", "Redeemed.receivedQuote"],
          },
        },
      },
    };
  });
  return { ...collection, rows, platformVolume24hUsdc: formatUnits(platform, 6) };
}

export async function projectBasketHistory(
  collection: FusionCollection,
  manifest: DepositDeployment,
  provider: JsonRpcProvider,
  { file, logger }: { file: string; logger: Logger },
): Promise<FusionCollection> {
  if (manifest.executionVersion !== 6 || manifest.chainId !== ANVIL_CHAIN_ID) return collection;
  const deployments = depositFactories(manifest);
  const identity = z.object({ chainId: z.literal(ANVIL_CHAIN_ID), instanceId: hashSchema });
  try {
    const before = identity.safeParse(await provider.send("anvil_metadata", []));
    if (!before.success || (manifest.instance && before.data.instanceId !== manifest.instance)) return collection;
    const result = await collectHistory(
      collection,
      {
        block: (height) => provider.getBlock(height),
        logs: (fromBlock, toBlock, topics) => provider.getLogs({ fromBlock, toBlock, topics: [topics] }),
      },
      {
        file,
        instance: before.data.instanceId,
        factories: deployments.map((d) => d.contracts.factory.toLowerCase()),
        start: Math.min(...deployments.map((d) => d.deploymentBlock)),
        logger,
      },
    );
    const after = identity.safeParse(await provider.send("anvil_metadata", []));
    return after.success && after.data.instanceId === before.data.instanceId ? result : collection;
  } catch (error) {
    logger.warn("Fusion history RPC unavailable", { name: error instanceof Error ? error.name : "unknown" });
    return collection;
  }
}
