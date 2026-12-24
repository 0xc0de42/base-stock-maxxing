import { z } from "zod";
import { decodeClankerIdentity } from "../../../packages/catalog-domain/src/identity";
import type { LaunchHints } from "../../../packages/fusion-read/src/launchHints";
import { BASE_CHAIN_ID, CLANKER_TOKENS_URL } from "../config/constants";
import { readBounded } from "../http/body";
/** A public index supplies only a receipt locator; shared readers prove provenance on chain. */
export function createLaunchHints(signal?: AbortSignal): LaunchHints {
  const cache = new Map<string, Awaited<ReturnType<LaunchHints["lookup"]>>>();
  return {
    forget: (token) => {
      cache.delete(token.toLowerCase());
    },
    async lookup(token) {
      const key = token.toLowerCase();
      if (cache.has(key)) return cache.get(key);
      const response = await fetch(
        `${CLANKER_TOKENS_URL}?chainId=${BASE_CHAIN_ID}&type=all&includeMarket=false&limit=1&q=${token}`,
        {
          headers: { accept: "application/json" },
          credentials: "omit",
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok || !response.body) throw new Error("Launch locator unavailable");
      const bytes = await readBounded(response.body, 1_000_000);
      if (bytes.kind === "error") throw new Error("Launch locator exceeds size bound");
      const decoded = z
        .object({ data: z.array(z.unknown()).max(1) })
        .parse(JSON.parse(new TextDecoder().decode(bytes.value)));
      for (const raw of decoded.data) {
        const identity = decodeClankerIdentity(raw),
          tx = z.object({ tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).safeParse(raw);
        if (
          identity.kind === "some" &&
          identity.value.address.toLowerCase() === key &&
          tx.success &&
          (identity.value.version === "v0" || identity.value.version === "v1")
        ) {
          // Runtime hexadecimal validation above establishes the template literal type.
          const hint = { factory: identity.value.factory, txHash: tx.data.tx_hash as `0x${string}` };
          cache.set(key, hint);
          return hint;
        }
      }
      cache.set(key, undefined);
      return undefined;
    },
  };
}
