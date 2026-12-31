import type { AssetLoadQuery, AssetRow } from "@fusion/catalog-contracts";
import { logger } from "../../config/logger";
import type { AssetClient } from "./client";

/** The API's limit for one lookup. */
const BATCH = 10;

/** `rows` by lower-case address. An asset in `settled` without a row has none, or its last read failed. */
export interface AssetHoldingsValue {
  rows: ReadonlyMap<string, AssetRow>;
  settled: ReadonlySet<string>;
}

export const emptyHoldings: AssetHoldingsValue = { rows: new Map(), settled: new Set() };

/** Public rows of the assets that listed markets hold, for their names and images only. Markets share most of their
 * assets, so each one is read once per deployment, one batch at a time and in the order asked for. */
export function createAssetHoldings(client: AssetClient) {
  const listeners = new Set<() => void>();
  let value = emptyHoldings;
  let wanted: readonly string[] = [];
  let answered = new Set<string>();
  let reading: AbortController | undefined;

  function settle(addresses: readonly string[], rows: readonly AssetRow[]) {
    value = {
      rows: new Map([...value.rows, ...rows.map((row) => [row.identity.address.toLowerCase(), row] as const)]),
      settled: new Set([...value.settled, ...addresses]),
    };
    for (const listener of listeners) listener();
  }
  const missing = () => wanted.filter((address) => !answered.has(address));
  async function read(scope: AssetLoadQuery["scope"], { signal }: AbortController) {
    const asked = new Set<string>();
    const next = () =>
      missing()
        .filter((address) => !asked.has(address))
        .slice(0, BATCH);
    for (let batch = next(); batch.length; batch = next()) {
      const response = await client.read({ version: 2, kind: "lookup", scope, addresses: batch }, signal);
      if (signal.aborted) return;
      // The next request for these assets tries again. Until then they show as having no image.
      if (response.kind === "error" || response.value.kind !== "lookup") return settle(missing(), []);
      const { rows, sources } = response.value;
      const found = new Set(rows.map((row) => row.identity.address.toLowerCase()));
      // An asset left out during an outage may still exist, so only a later request can tell.
      const complete = sources.every(({ status }) => status === "healthy");
      for (const address of batch) {
        asked.add(address);
        if (complete || found.has(address)) answered.add(address);
      }
      settle(batch, rows);
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => value,
    /** Replaces what is still to be read, most urgent first. An asset that was already answered is not read again. */
    want(scope: AssetLoadQuery["scope"], addresses: readonly string[]) {
      wanted = [...new Set(addresses.map((address) => address.toLowerCase()))];
      if (reading || !missing().length) return;
      const controller = new AbortController();
      reading = controller;
      read(scope, controller)
        .catch((error: unknown) => {
          // The client answers an expected failure with a result; a throw here is a defect. Surface it, don't hang.
          logger.error("assets.holdings.defect", { error });
          if (!controller.signal.aborted) settle(missing(), []);
        })
        .finally(() => {
          if (reading === controller) reading = undefined;
        });
    },
    /** For a replaced fork, whose assets are not the ones read before. */
    reset() {
      reading?.abort();
      reading = undefined;
      answered = new Set();
      value = emptyHoldings;
      for (const listener of listeners) listener();
    },
  };
}
