import { Interface, type AbstractProvider } from "ethers";
import { none, some, type Option } from "@fusion/catalog-contracts";
import listing from "../catalog/cstockListing.json";
import { MULTICALL3, multicallAbi } from "../catalog/multicall";
import { VAULT_EXECUTION_ABI } from "../../../packages/fusion-read/src/vaultRoutes";
import type { Logger } from "../config/logger";
import { withinTimeout } from "../deadline";
import { REGISTRY_TTL_MS } from "./collection";

/** Lowercase addresses of the listed stocks this deployment's executor can trade, or none if it could not be read. */
export type StockRoutes = () => Promise<Option<ReadonlySet<string>>>;
export const STOCK_ROUTES_TTL_MS = 30_000;
const STOCK_KIND = 1n;
interface StockRouteOptions {
  logger: Logger;
  timeoutMs: number;
  now?: () => number;
}
const executorAbi = new Interface(VAULT_EXECUTION_ABI);

/** One block-pinned read for the whole list. A partial or replaced answer counts as unreadable, never as "not tradable". */
export function createStockRoutes(
  provider: Pick<AbstractProvider, "getBlock" | "call">,
  executor: string,
  { logger, timeoutMs, now = Date.now }: StockRouteOptions,
): StockRoutes {
  const stocks = listing.stocks.map((stock) => stock.address.toLowerCase());
  const data = multicallAbi.encodeFunctionData("aggregate3", [
    stocks.map((stock) => [executor, false, executorAbi.encodeFunctionData("assetKind", [stock])]),
  ]);
  async function read(): ReturnType<StockRoutes> {
    const head = await provider.getBlock("latest");
    if (!head?.hash) return none();
    const [entries] = multicallAbi.decodeFunctionResult(
      "aggregate3",
      await provider.call({ to: MULTICALL3, data, blockTag: head.number }),
    );
    if (entries.length !== stocks.length) return none();
    const accepted = stocks.filter((_, i) => {
      const [kind]: unknown[] = executorAbi.decodeFunctionResult("assetKind", entries[i][1]);
      return kind === STOCK_KIND;
    });
    return (await provider.getBlock(head.number))?.hash === head.hash ? some(new Set(accepted)) : none();
  }
  let pending: ReturnType<StockRoutes> | undefined;
  let cached: { until: number; routes: Awaited<ReturnType<StockRoutes>> } | undefined;
  return () => {
    if (cached && cached.until > now()) return Promise.resolve(cached.routes);
    return (pending ??= withinTimeout(
      read().catch((error: unknown) => {
        logger.warn("catalog.stocks.failed", { error });
        return none();
      }),
      timeoutMs,
      none(),
    )
      .then((routes) => {
        cached = { until: now() + (routes.kind === "some" ? STOCK_ROUTES_TTL_MS : REGISTRY_TTL_MS), routes };
        return routes;
      })
      .finally(() => {
        pending = undefined;
      }));
  };
}
