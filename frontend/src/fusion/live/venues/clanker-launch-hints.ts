import type { LaunchHints } from "../../../../../packages/fusion-read/src/launchHints";
import { BASE_CHAIN_ID } from "../../../config/constants";
import { createAssetClient } from "../../assets/client";
import type { AssetDeploymentScope } from "../../assets/views";
import type { Address } from "../types";
import { sameAddress } from "../units";
import { BASE_CLANKER_DEPLOYMENTS } from "./clanker-deployments";

type LaunchHint = NonNullable<Awaited<ReturnType<LaunchHints["lookup"]>>>;
const LOOKUP_TIMEOUT_MS = 15_000;
// A launch transaction is the same for every deployment, so located hints are shared by token.
const hints = new Map<string, LaunchHint>();
const pending = new Map<string, Promise<LaunchHint | undefined>>();
let queue: Promise<void> = Promise.resolve();

/** Undefined means the backend reached its Clanker source and knows no early launch of this token. */
async function readLaunchHint(token: Address, deployment: AssetDeploymentScope): Promise<LaunchHint | undefined> {
  const scope = { chainId: BASE_CHAIN_ID, deploymentId: deployment.contracts.factory.toLowerCase() };
  const result = await createAssetClient().read(
    { version: 2, kind: "lookup", scope, addresses: [token] },
    AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  );
  if (result.kind === "ok" && result.value.kind === "lookup") {
    const { launchHints = [], sources } = result.value;
    const row = launchHints.find((hint) => sameAddress(hint.token, token));
    if (row) {
      const early = BASE_CLANKER_DEPLOYMENTS.find(
        (d) => (d.version === "v0" || d.version === "v1") && sameAddress(d.factory, row.factory),
      );
      // The contract validates the hexadecimal hash before narrowing the domain type.
      return early && { factory: early.factory, txHash: row.txHash as LaunchHint["txHash"] };
    }
    if (sources.some((source) => source.source === "clanker" && source.status === "healthy")) return undefined;
  }
  throw new Error("Clanker launch transaction lookup is unavailable");
}

/** Only the early factories need a transaction locator, and only our backend looks it up. The receipt on
 * the selected chain independently proves the emitter, creation event, token and position ID. */
export function launchHints(deployment: AssetDeploymentScope): LaunchHints {
  return {
    forget(token) {
      hints.delete(token.toLowerCase());
    },
    async lookup(token) {
      const key = token.toLowerCase();
      const cached = hints.get(key);
      if (cached) return cached;
      const existing = pending.get(key);
      if (existing) return existing;
      // Share concurrent lookups and send one at a time, leaving backend capacity for the asset tables.
      const lookup = queue
        .then(async () => {
          const hint = await readLaunchHint(token, deployment);
          if (hint) {
            const oldest = hints.keys().next();
            if (hints.size >= 1024 && !oldest.done) hints.delete(oldest.value);
            hints.set(key, hint);
          }
          return hint;
        })
        .finally(() => {
          pending.delete(key);
        });
      queue = lookup.then(
        () => undefined,
        () => undefined,
      );
      pending.set(key, lookup);
      return lookup;
    },
  };
}
