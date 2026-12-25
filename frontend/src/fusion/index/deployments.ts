import type { Backend } from "../core";
import type { IndexClient } from "./client";
import { combinedIndexHost, combinedMarketLoad } from "./combinedHost";
import { indexOriginalHost } from "./originalHost";

/** The host verifies the registry on chain before the detail view selects a transaction client. */
export function indexClientForFactory(factory: string | undefined, ...clients: (IndexClient | undefined)[]) {
  if (!factory) return undefined;
  return clients.find((client) => client?.manifest.contracts.factory.toLowerCase() === factory.toLowerCase());
}

export function indexDeploymentHost(
  primary: IndexClient,
  scope: string,
  ...previous: (IndexClient | undefined)[]
): Backend {
  const clients = previous.filter((client) => client !== undefined);
  const current = indexOriginalHost(primary, scope, clients);
  const earlier = clients.map((client) => indexOriginalHost(client, scope));
  if (!earlier.length) return current;
  // Detail lookup falls back only for an unregistered token. Aggregate reads pin
  // each older registry to the primary block, preserving its wallet context.
  const fallback = earlier.slice(1).reduce<Backend>((host, extra) => combinedIndexHost(host, extra), earlier[0]);
  const combined = combinedIndexHost(fallback, current);
  const all = earlier.reduce<Backend>((host, extra) => ({ ...host, load: combinedMarketLoad(host, extra) }), current);
  return { ...combined, load: all.load };
}
