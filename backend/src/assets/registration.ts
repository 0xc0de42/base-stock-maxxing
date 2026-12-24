import { isDeepStrictEqual } from "node:util";
import {
  assetRowSchema,
  none,
  ok,
  some,
  type AssetRow,
  type ExecutionContext,
  type Result,
} from "@fusion/catalog-contracts";
import { withinDeadline } from "../deadline";
import { missing, qualifyFreshness } from "./normalize";
import type { FusionCollection, FusionRead } from "./fusion";
import type { Registration, RegistrationPosition } from "./registry";
import type { InvalidRpcData } from "./rpcValues";
import { BASE_CHAIN_ID } from "../config/constants";
import type { Logger } from "../config/logger";

export const VALUATION_INTERVAL_MS = 60_000;
export const VALUATION_RETENTION_MS = 300_000;
type VerifiedShare = {
  address: string;
  name: string;
  symbol: string;
  creator: string;
  image?: AssetRow["metadata"]["image"];
};

/** Only a verified share may inherit registration evidence. Keep the block position
 * internal and publish the block time through the existing creation date field. */
export function registeredRows<T>(rows: AssetRow[], entries: Registration<T>[], share: (entry: T) => string) {
  const byShare = new Map(entries.map((entry) => [share(entry.value).toLowerCase(), entry]));
  const registrationPositions = new Map<string, RegistrationPosition>();
  const registered = rows.map((row) => {
    const key = row.identity.address.toLowerCase();
    const entry = byShare.get(key);
    if (!entry) return row;
    const { blockNumber, transactionIndex, logIndex, createdAtMs } = entry;
    registrationPositions.set(key, { blockNumber, transactionIndex, logIndex });
    return { ...row, metadata: { ...row.metadata, createdAtMs } };
  });
  return { rows: registered, registrationPositions };
}

/** Cache immutable identity only, keyed by the canonical registration log. An
 * unpriced portfolio has no reported backing amount, even a partial zero. */
export function createIdentityReader<T>(deploymentId: string, logger: Logger) {
  const identities = new Map<string, AssetRow>();
  return async (
    entries: Registration<T>[],
    execution: ExecutionContext,
    verify: (item: T) => Promise<Result<VerifiedShare, InvalidRpcData>>,
    signal?: AbortSignal,
  ) => {
    const live = new Set(entries.map((entry) => entry.id));
    for (const key of identities.keys()) if (!live.has(key)) identities.delete(key);
    const unverified: unknown[] = [];
    const todo = entries.filter((entry) => !identities.has(entry.id)).values();
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (const entry of todo) {
          if (signal?.aborted) return;
          try {
            const verified = await verify(entry.value);
            if (verified.kind === "error") {
              unverified.push(verified.error);
              continue;
            }
            const info = verified.value;
            const row = assetRowSchema.safeParse({
              identity: { address: info.address, chainId: BASE_CHAIN_ID },
              execution,
              classification: "fusion-portfolio",
              metadata: {
                name: info.name,
                symbol: info.symbol,
                creator: some({ address: info.creator, role: "creator" }),
                image: info.image ?? none(),
                createdAtMs: none(),
              },
              provenance: ["fusion"],
              valuation: { primary: missing(), alternatives: [] },
              returns: { "1h": missing(), "4h": missing(), "12h": missing(), "24h": missing() },
              supplyValue: missing(),
              volume24h: missing(),
              holders: missing(),
              capabilities: { status: "unverified", deploymentId },
              extension: { kind: "fusion", backing: missing(), backingChange7d: missing("insufficient-history") },
            });
            if (row.success) identities.set(entry.id, row.data);
            else unverified.push(row.error);
          } catch (error) {
            unverified.push(error);
          }
        }
      }),
    );
    // These identities stay pending for a subsequent verified read.
    if (unverified.length)
      logger.warn("catalog.identity.unverified", { deploymentId, count: unverified.length, error: unverified[0] });
    const rows = new Map<string, AssetRow>();
    for (const { id } of entries) {
      const row = identities.get(id);
      if (row && isDeepStrictEqual(row.execution, execution)) rows.set(row.identity.address.toLowerCase(), row);
      else identities.delete(id);
    }
    return { rows: [...rows.values()], partial: rows.size !== entries.length };
  };
}

interface PublicRegistryOptions {
  logger: Logger;
  now?: () => number;
  validationMs?: number;
  intervalMs?: number;
}

/** Registration is independent of route pricing and nested backing.
 * An older price is usable only while its own block is still canonical: `validate`
 * resolves false when it isn't or when the check fails, and never rejects. */
export function publicRegistry(
  read: FusionRead,
  validate: (value: FusionCollection) => Promise<boolean>,
  { logger, now = Date.now, validationMs = 500, intervalMs = VALUATION_INTERVAL_MS }: PublicRegistryOptions,
): FusionRead {
  let lastStart = -Infinity;
  let prices: FusionCollection | undefined;
  const pricedAt = new Map<string, number>();
  let running = false;
  let known: Set<string> | undefined;
  const additions = new Set<string>();
  let visible: readonly string[] = [];

  function scheduleMetrics() {
    if (!running && known?.size && (additions.size || now() - lastStart >= intervalMs)) {
      const priority = [...additions, ...visible];
      additions.clear();
      running = true;
      lastStart = now();
      void read(AbortSignal.timeout(20_000), "metrics", priority)
        .then((result) => {
          if (result.kind === "ok") {
            const next = result.value;
            const previous = prices;
            const retained = new Map(
              previous && isDeepStrictEqual(previous.execution, next.execution) && next.enumeration === "partial"
                ? previous.rows
                    .filter(
                      (row) =>
                        now() - (pricedAt.get(row.identity.address.toLowerCase()) ?? -Infinity) <=
                        VALUATION_RETENTION_MS,
                    )
                    .map((row) => [row.identity.address.toLowerCase(), row])
                : [],
            );
            for (const row of next.rows) {
              const key = row.identity.address.toLowerCase();
              retained.set(key, row);
              pricedAt.set(key, next.fetchedAtMs);
            }
            for (const key of pricedAt.keys()) if (!retained.has(key)) pricedAt.delete(key);
            prices = { ...next, rows: [...retained.values()] };
          } else if (result.error.code === "BLOCK_REPLACED") prices = undefined;
        })
        .catch((error) => {
          logger.error("Fusion valuation failed", { error });
        })
        .finally(() => {
          running = false;
          // A launch during an older pass gets the next budget without waiting a full interval.
          if (additions.size) scheduleMetrics();
        });
    }
  }

  return async (signal, _phase, watched) => {
    const live = await read(signal, "registry");
    if (live.kind === "error") {
      if (live.error.code === "BLOCK_REPLACED") {
        prices = undefined;
        known = undefined;
        additions.clear();
        lastStart = -Infinity;
      }
      return live;
    }
    const registry = live.value;
    const current = new Set(registry.rows.map((row) => row.identity.address.toLowerCase()));
    if (known) {
      for (const key of current) if (!known.has(key)) additions.add(key);
      if (registry.enumeration === "partial") for (const key of known) current.add(key);
    }
    known = current;
    for (const key of additions) if (!current.has(key)) additions.delete(key);
    visible = watched ?? [];
    scheduleMetrics();
    const cached = prices;
    if (
      !cached ||
      signal?.aborted ||
      now() - cached.fetchedAtMs > VALUATION_RETENTION_MS ||
      !isDeepStrictEqual(cached.execution, registry.execution)
    )
      return live;
    // A slow canonicality check can drop the old marks but must never hold the live identity list.
    const timeout = AbortSignal.timeout(validationMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (!(await withinDeadline(validate(cached), deadline, false))) return live;
    const valued = new Map(cached.rows.map((row) => [row.identity.address.toLowerCase(), row]));
    return ok({
      ...registry,
      rows: registry.rows.map((row) => {
        const price = valued.get(row.identity.address.toLowerCase());
        return price &&
          now() - (pricedAt.get(row.identity.address.toLowerCase()) ?? -Infinity) <= VALUATION_RETENTION_MS &&
          price.extension.kind === "fusion" &&
          row.extension.kind === "fusion" &&
          price.extension.factory === row.extension.factory &&
          isDeepStrictEqual(price.metadata.creator, row.metadata.creator)
          ? qualifyFreshness(
              {
                ...price,
                metadata: {
                  ...price.metadata,
                  image: row.metadata.image.kind === "some" ? row.metadata.image : price.metadata.image,
                  createdAtMs: row.metadata.createdAtMs,
                },
              },
              now(),
              intervalMs + 20_000,
            )
          : row;
      }),
    });
  };
}
