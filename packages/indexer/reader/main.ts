import { runStocks } from "./stock-check.js";
import { runTrending } from "./trending.js";
import { none, type Option } from "@fusion/catalog-contracts";
import type { Address } from "viem";
import { parseReaderConfig } from "./manifest.js";
import { runReviews } from "./review/worker.js";
import { routeWake } from "./route-wake.js";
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
  const wake = routeWake(config.value.databaseUrl, stop.signal, () => console.error("READER_LISTEN_IO"));
  const discovery = Promise.all([
    runStocks(config.value, pool, stop.signal),
    runTrending(config.value, pool, stop.signal),
  ])
    .then(() => undefined)
    .catch((cause: unknown) => {
      stop.abort();
      return cause instanceof Error ? cause : new Error("Unexpected discovery failure");
    });
  const reviews = runReviews(config.value, pool, stop.signal).catch((cause: unknown) => {
    stop.abort();
    return cause instanceof Error ? cause : new Error("Unexpected review failure");
  });
  try {
    const reader = createChainReader(config.value, pool);
    let nextValuation = 0;
    let nextHead = 0;
    let verified = false;
    let after: Option<Address> = none();
    while (!stop.signal.aborted) {
      await wake.subscribe();
      const valuationDue = Date.now() >= nextValuation;
      if (valuationDue || Date.now() >= nextHead) {
        const result = await reader.poll(valuationDue ? { kind: "valuation", after } : { kind: "stocks" });
        if (result.kind === "error") console.error(result.error.code);
        else {
          if (result.value.stockFailure.kind === "some") console.error(result.value.stockFailure.value.code);
          if (valuationDue) after = result.value.nextVault;
        }
        verified = result.kind === "ok";
        nextHead = Date.now() + 5_000;
        if (valuationDue)
          nextValuation = after.kind === "some" ? nextHead : Date.now() + config.value.valuationIntervalMs;
      }
      if (verified) {
        const result = await reader.routes(stop.signal);
        if (result.kind === "error") {
          console.error(result.error.code);
          verified = false;
          nextHead = Math.min(nextHead, Date.now() + 500);
        } else {
          if (result.value.writes) console.info("ROUTE_OBSERVATIONS", result.value);
          if (result.value.more) continue;
        }
      }
      await wake.wait(Math.min(nextHead, nextValuation) - Date.now());
    }
  } finally {
    stop.abort();
    try {
      const [, defect, discoveryDefect] = await Promise.all([wake.close(), reviews, discovery]);
      if (defect) throw defect;
      if (discoveryDefect) throw discoveryDefect;
    } finally {
      await pool.end();
    }
  }
}

await main().catch(() => {
  console.error("UNEXPECTED_READER_FAILURE");
  process.exitCode = 1;
});
