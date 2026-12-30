import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import type { Address, Hex } from "viem";
import type { Pool } from "pg";
import { z } from "zod";
import listing from "../../../backend/src/catalog/cstockListing.json" with { type: "json" };
import { contractAddress } from "../src/sources.js";
import { basketPrices, type HeldAsset } from "./basket-prices.js";
import { routeRpc } from "./route-rpc.js";
import type { ReaderConfig } from "./manifest.js";
import { observations, type AggregateError } from "./multicall.js";
import { queries, type Observation, type ObservationQuery } from "./observations.js";
import { routeWorker, type RouteProgress } from "./route-worker.js";
import { readerStore, type StoreError } from "./store.js";
import { verification, type Fetcher, type VerificationError, type VerifiedHead } from "./verification.js";

export type ReaderError =
  VerificationError | StoreError | AggregateError | { code: "READER_BUSY" | "INVALID_OBSERVATIONS" };
export interface Sample {
  readonly head: VerifiedHead;
  readonly observations: readonly Observation[];
}
type SampleResult = Result<Sample, ReaderError>;
type Poll = { kind: "stocks" } | { kind: "valuation"; after: Option<Address> };
type Work = Poll | { kind: "sample"; input: readonly ObservationQuery[] };
type PollResult = Result<Sample & { nextVault: Option<Address>; stockFailure: Option<ReaderError> }, ReaderError>;

export interface ChainReader {
  /** Refresh just the head without waiting for a Ponder view or market data. */
  verify(): Promise<SampleResult>;
  /** Internal, fixed read vocabulary. No HTTP handler consumes these inputs. */
  sample(input: readonly ObservationQuery[]): Promise<SampleResult>;
  /** Drain only the typed PostgreSQL work bound to our verified head. */
  routes(signal: AbortSignal): Promise<RouteProgress>;
  /** Refresh listed stocks, then optionally observe a vault page at the same hash. */
  poll(work: Poll): Promise<PollResult>;
}

const stocks = z
  .object({
    chainId: z.literal(8453),
    schemaVersion: z.literal(1),
    stocks: z
      .array(z.object({ address: contractAddress }))
      .min(1)
      .max(192),
  })
  .transform(({ stocks }) =>
    stocks.flatMap(({ address: asset }) => [
      { asset, method: "totalSupply" as const },
      { asset, method: "assetKind" as const },
    ]),
  )
  .safeParse(listing);

export function createChainReader(config: ReaderConfig, pool: Pool, fetcher: Fetcher = fetch): ChainReader {
  const store = readerStore(config, pool);
  const check = verification(config, fetcher);
  const worker = routeWorker(config, pool, fetcher);
  let published: { head: VerifiedHead; startedAt: Date } | undefined;
  const batch = observations(config, fetcher);
  const structural = new Map<string, Hex>();
  const [primary] = config.manifest.sources;
  const indexed =
    primary.issuanceModel === "clanker-vault" && primary.routePolicyVersion !== undefined
      ? some(primary.contracts.factory)
      : none<Address>();
  let pending: { key: string; task: Promise<PollResult> } | undefined;
  let stockProgress: Option<{ head: VerifiedHead; missing: ObservationQuery[] }> = none();

  async function withdraw<E extends ReaderError>(startedAt: Date, failure: E): Promise<Result<never, E | StoreError>> {
    published = undefined;
    stockProgress = none();
    batch.clear();
    worker.clear();
    structural.clear();
    const result = await store.invalidate(startedAt);
    return result.kind === "error" ? result : err(failure);
  }

  async function observe(
    head: VerifiedHead,
    startedAt: Date,
    input: readonly ObservationQuery[],
    holdings: readonly HeldAsset[] = [],
  ): Promise<Result<Observation[], ReaderError>> {
    if (!input.length) return ok([]);
    const unique = [...new Map(input.map((query) => [JSON.stringify(query), query])).values()];
    const collected = await batch.collect(head, unique);
    const rpc = routeRpc(
      config,
      head,
      fetcher,
      { structural: 0, validation: 0, quotes: 0, simulations: 0, writes: 0 },
      structural,
    );
    const prices = collected.kind === "ok" ? await basketPrices(rpc, holdings, indexed, Date.now() + 5000) : [];
    const latest = await check.recheck(head);
    if (latest.kind === "error") return withdraw(startedAt, latest.error);
    if (collected.kind === "error") {
      if (collected.error.code === "CHAIN_MISMATCH") return withdraw(startedAt, collected.error);
      return collected;
    }
    const saved = await store.save(head, collected.value, prices);
    if (saved.kind === "error") return saved;
    const byQuery = new Map(collected.value.map((row) => [JSON.stringify(row.query), row]));
    const ordered: Observation[] = [];
    for (const query of input) {
      const row = byQuery.get(JSON.stringify(query));
      if (!row) return err({ code: "INVALID_OBSERVATIONS" });
      ordered.push(row);
    }
    return ok(ordered);
  }

  async function run(work: Work): Promise<PollResult> {
    const startedAt = new Date();
    const previous = await store.lastHead();
    if (previous.kind === "error") return previous;
    const verified = await check.verify();
    if (verified.kind === "error") return withdraw(startedAt, verified.error);
    const head = verified.value;
    if (previous.value.kind === "some") {
      const last = previous.value.value;
      if (head.number < last.number || (head.number === last.number && head.hash !== last.hash))
        return withdraw(startedAt, { code: "HEAD_CHANGED" });
      if (head.number > last.number) {
        const valid = await check.recheck(last);
        if (valid.kind === "error") return withdraw(startedAt, valid.error);
      }
    }
    const proof = await store.publish(head, startedAt);
    if (proof.kind === "error") return proof;
    published = { head, startedAt };
    if (work.kind === "sample") {
      const result = await observe(head, startedAt, work.input);
      return result.kind === "error"
        ? result
        : ok({ head, observations: result.value, nextVault: none(), stockFailure: none() });
    }

    // Advance only after committing evidence. A failed page or a slow price
    // lookup must not hold up listed stocks at a newly published head.
    if (!stocks.success) return err({ code: "INVALID_OBSERVATIONS" });
    const reads =
      stockProgress.kind === "some" &&
      stockProgress.value.head.number === head.number &&
      stockProgress.value.head.hash === head.hash
        ? stockProgress.value.missing
        : stocks.data;
    const listed = await observe(head, startedAt, reads);
    if (listed.kind === "error") {
      // A failed aggregate can retry on the next head check without starving
      // routes or vaults. A failed canonical recheck always withdraws proof.
      if (!published || !["INVALID_MULTICALL", "RPC_TIMEOUT", "RPC_UNAVAILABLE"].includes(listed.error.code))
        return listed;
    } else {
      stockProgress = some({
        head,
        missing: listed.value.filter((row) => row.value.kind === "error").map((row) => row.query),
      });
    }
    const observations = listed.kind === "ok" ? listed.value : [];
    const stockFailure = listed.kind === "error" ? some(listed.error) : none();
    if (work.kind === "stocks") return ok({ head, observations, stockFailure, nextVault: none() });

    const vaults = await store.vaults(work.after);
    if (vaults.kind === "error") return vaults;
    const inputs = queries.safeParse(vaults.value.queries);
    if (!inputs.success) return err({ code: "INVALID_OBSERVATIONS" });
    const page = await observe(head, startedAt, inputs.data, vaults.value.holdings);
    if (page.kind === "error") return page;
    return ok({ head, observations: [...observations, ...page.value], stockFailure, nextVault: vaults.value.next });
  }

  function poll(work: Work): Promise<PollResult> {
    if (work.kind === "sample") {
      const parsed = queries.safeParse(work.input);
      if (!parsed.success) return Promise.resolve(err({ code: "INVALID_OBSERVATIONS" }));
      work = { kind: "sample", input: parsed.data };
    }
    const key = JSON.stringify(work);
    if (pending) return pending.key === key ? pending.task : Promise.resolve(err({ code: "READER_BUSY" }));
    const task = run(work).finally(() => {
      pending = undefined;
    });
    pending = { key, task };
    return task;
  }

  function sample(input: readonly ObservationQuery[]): Promise<SampleResult> {
    return poll({ kind: "sample", input });
  }
  async function routes(signal: AbortSignal): Promise<RouteProgress> {
    const current = published;
    if (!current || Date.now() - current.startedAt.getTime() >= 15_000) return err({ code: "STALE_PROOF" });
    return worker.drain(current.head, signal, async () => {
      const verified = await check.recheck(current.head, true);
      if (verified.kind === "error" && current === published) return withdraw(current.startedAt, verified.error);
      return verified;
    });
  }
  return { sample, poll, routes, verify: () => sample([]) };
}
