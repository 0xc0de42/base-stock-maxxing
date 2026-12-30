import { setTimeout as wait } from "node:timers/promises";
import { none, type Option } from "@fusion/catalog-contracts";
import type { Address } from "viem";
import { parseReaderConfig } from "./manifest.js";
import { createChainReader } from "./runtime.js";
import { openReaderPool } from "./store.js";

async function main(): Promise<void> {
  const config = parseReaderConfig(process.env);
  if (config.kind === "error") {
    console.error(config.error.code);
    process.exitCode = 1;
    return;
  }
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  const pool = openReaderPool(config.value, () => console.error("READER_DATABASE_IO"));
  try {
    const reader = createChainReader(config.value, pool);
    let nextSample = 0;
    let after: Option<Address> = none();
    while (!stop.signal.aborted) {
      if (Date.now() >= nextSample) {
        const result = await reader.poll(after);
        if (result.kind === "error") console.error(result.error.code);
        else after = result.value.nextVault;
        nextSample = Date.now() + (after.kind === "some" ? 5_000 : config.value.valuationIntervalMs);
      } else {
        const result = await reader.verify();
        if (result.kind === "error") console.error(result.error.code);
      }
      try {
        await wait(5_000, undefined, { signal: stop.signal });
      } catch (cause) {
        if (!stop.signal.aborted || !(cause instanceof Error) || cause.name !== "AbortError") throw cause;
      }
    }
  } finally {
    await pool.end();
  }
}

await main().catch(() => {
  console.error("UNEXPECTED_READER_FAILURE");
  process.exitCode = 1;
});
