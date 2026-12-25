import type { Backend } from "../core";
import type { IndexClient } from "./client";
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
  const hosts = [current, ...clients.map((client) => indexOriginalHost(client, scope))];
  return {
    // The current deployment supplies the shell and the wallet context.
    ...current,
    resumeTransactions(account) {
      for (const host of hosts) host.resumeTransactions(account);
    },
    // Only a token that no newer deployment registered is looked up in an older one.
    async loadTokenSnapshot(identity, account, signal) {
      let result = await current.loadTokenSnapshot(identity, account, signal);
      for (const host of hosts.slice(1)) {
        if (result.kind === "ok" || result.error.code !== "NOT_FOUND") return result;
        result = await host.loadTokenSnapshot(identity, account, signal);
      }
      return result;
    },
  };
}
