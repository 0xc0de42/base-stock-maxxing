import { err, ok, type AssetLoadQuery, type BlockReference, type Result } from "@fusion/catalog-contracts";
import type { AssetClient } from "../assets/client";
import type { ExecutionRoute, TokenMeta } from "../live/types";
import type { InputFailure } from "../live/units";

type ClankerPath = { block: BlockReference; route: ExecutionRoute; metadata?: Omit<TokenMeta, "address"> };
export type ClankerPaths = ReadonlyMap<string, ClankerPath>;

/** One read at review for the whole selection. The scoped catalog client
 * checks the deployment and execution context. No path is taken from a draft. */
export async function readClankerPaths(
  client: AssetClient,
  scope: AssetLoadQuery["scope"],
  addresses: string[],
  signal: AbortSignal,
): Promise<Result<ClankerPaths, InputFailure<"NO_ROUTE">>> {
  const response = await client.read({ version: 2, kind: "lookup", scope, addresses }, signal);
  if (response.kind === "error" || response.value.kind !== "lookup")
    return err({ code: "NO_ROUTE", message: "The saved trading routes could not be loaded. Retry review." });
  const paths = new Map<string, ClankerPath>();
  for (const { identity, capabilities, metadata } of response.value.rows) {
    if (capabilities.status === "verified" && capabilities.clankerRoute)
      paths.set(identity.address.toLowerCase(), {
        route: capabilities.clankerRoute,
        block: capabilities.block,
        ...(capabilities.tokenDecimals !== undefined &&
          metadata.name !== identity.address &&
          metadata.symbol !== identity.address && {
            metadata: { name: metadata.name, symbol: metadata.symbol, decimals: capabilities.tokenDecimals },
          }),
      });
  }
  for (const token of addresses)
    if (!paths.has(token.toLowerCase()))
      return err({
        code: "NO_ROUTE",
        message: `The trading route for ${token} is no longer available. Refresh the basket.`,
      });
  return ok(paths);
}
