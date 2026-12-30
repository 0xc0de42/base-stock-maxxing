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
type PollResult = Result<Sample & { nextVault: Option<Address> }, ReaderError>;

export interface ChainReader {
  /** Refresh just the head without waiting for a Ponder view or market data. */
  verify(): Promise<SampleResult>;
  /** Internal, fixed read vocabulary. No HTTP handler consumes these inputs. */
  sample(input: readonly ObservationQuery[]): Promise<SampleResult>;
  /** Drain only the typed PostgreSQL work bound to our verified head. */
  routes(signal: AbortSignal): Promise<RouteProgress>;
  /** Observe listed stocks and known vault holdings at a shared hash. */
  poll(after?: Option<Address>): Promise<PollResult>;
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
    primary.issuanceModel === "clanker-vault" && primary.routePolicyVersion === 1
      ? some(primary.contracts.factory)
      : none<Address>();
  let pending: { key: string; task: Promise<SampleResult> } | undefined;

  async function run(input: ObservationQuery[], holdings: readonly HeldAsset[]): Promise<SampleResult> {
    const startedAt = new Date();
    async function withdraw(failure: ReaderError): Promise<SampleResult> {
      published = undefined;
      batch.clear();
      worker.clear();
      structural.clear();
      const result = await store.invalidate(startedAt);
      return result.kind === "error" ? result : err(failure);
    }
    const previous = await store.lastHead();
    if (previous.kind === "error") return previous;
    const verified = await check.verify();
    if (verified.kind === "error") return withdraw(verified.error);
    const head = verified.value;
    if (previous.value.kind === "some") {
      const last = previous.value.value;
      if (head.number < last.number || (head.number === last.number && head.hash !== last.hash))
        return withdraw({ code: "HEAD_CHANGED" });
      if (head.number > last.number) {
        const valid = await check.recheck(last);
        if (valid.kind === "error") return withdraw(valid.error);
      }
    }
    const proof = await store.publish(head, startedAt);
    if (proof.kind === "error") return proof;
    published = { head, startedAt };
    if (!input.length) return ok({ head, observations: [] });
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
    if (latest.kind === "error") return withdraw(latest.error);
    if (collected.kind === "error") {
      if (collected.error.code === "CHAIN_MISMATCH") return withdraw(collected.error);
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
    return ok({ head, observations: ordered });
  }

  function sample(input: readonly ObservationQuery[], holdings: readonly HeldAsset[] = []): Promise<SampleResult> {
    const parsed = queries.safeParse(input);
    if (!parsed.success) return Promise.resolve(err({ code: "INVALID_OBSERVATIONS" }));
    const key = JSON.stringify([parsed.data, holdings]);
    if (pending) return pending.key === key ? pending.task : Promise.resolve(err({ code: "READER_BUSY" }));
    const task = run(parsed.data, holdings).finally(() => {
      pending = undefined;
    });
    pending = { key, task };
    return task;
  }

  async function poll(after: Option<Address> = none()): Promise<PollResult> {
    if (!stocks.success) return err({ code: "INVALID_OBSERVATIONS" });
    const vaults = await store.vaults(after);
    const inputs: ObservationQuery[] = stocks.data.stocks.flatMap(({ address: asset }) => [
      { asset, method: "totalSupply" as const },
      { asset, method: "assetKind" as const },
    ]);
    if (vaults.kind === "ok") inputs.push(...vaults.value.queries);
    const sampled = await sample(inputs, vaults.kind === "ok" ? vaults.value.holdings : []);
    if (sampled.kind === "error") return sampled;
    return vaults.kind === "error" ? vaults : ok({ ...sampled.value, nextVault: vaults.value.next });
  }
  async function routes(signal: AbortSignal): Promise<RouteProgress> {
    const current = published;
    if (!current || Date.now() - current.startedAt.getTime() >= 15_000) return err({ code: "STALE_PROOF" });
    return worker.drain(current.head, signal, async () => {
      const verified = await check.recheck(current.head, true);
      if (verified.kind === "error" && current === published) {
        published = undefined;
        batch.clear();
        worker.clear();
        structural.clear();
        const invalidated = await store.invalidate(current.startedAt);
        if (invalidated.kind === "error") return invalidated;
      }
      return verified;
    });
  }
  return { sample, poll, routes, verify: () => sample([]) };
}
