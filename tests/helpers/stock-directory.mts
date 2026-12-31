import { isAddress } from "viem";
import { err, ok, type ExecutionContext } from "@fusion/catalog-contracts";
import type { AssetCollection } from "../../backend/src/assets/collection.js";
import { readCStocks } from "../../backend/src/catalog/cstocks.js";
import { projectStocks } from "../../backend/src/indexing/stocks.js";
import markets from "../../backend/src/catalog/cstockPools.json" with { type: "json" };

/** Offline evidence for the reviewed pools. A live executor must supply its own asset kinds. */
export function stockDirectory(
  deploymentId: string,
  execution: ExecutionContext,
  block: { number: string; hash: string },
  mode: "directory" | "passing" = "directory",
) {
  const directory = readCStocks();
  if (directory.kind === "error") return err(directory.error);
  const enabled = new Map(markets.pools.map(({ address, pool }) => [address.toLowerCase(), pool.toLowerCase()]));
  const evidence = directory.value.rows.map(({ identity }) => {
    const asset = identity.address.toLowerCase();
    const pool = enabled.get(asset);
    const probe = mode === "passing" && pool && isAddress(pool)
      ? { pool, outcome: "ready" as const, checked_at: new Date(), spot: "123.45" }
      : {};
    return [asset, { ...probe, kind: enabled.has(asset) ? "1" : "0", supply: null, measured_at: null }] as const;
  });
  const { health, rows } = projectStocks(directory.value, deploymentId, execution, block, new Map(evidence));
  return ok<AssetCollection>({
    rows,
    execution,
    sources: [health],
    dataRevision: block.hash,
    createdAtMs: directory.value.fetchedAtMs,
  });
}
