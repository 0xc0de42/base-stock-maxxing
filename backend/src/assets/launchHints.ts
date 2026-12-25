import { err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { z } from "zod";
import { decodeClankerIdentity } from "../../../packages/catalog-domain/src/identity";
import type { LaunchHints } from "../../../packages/fusion-read/src/launchHints";
import { BASE_CHAIN_ID, CLANKER_TOKENS_URL } from "../config/constants";
import { parseJson } from "../decode";
import { readBounded, type BodyTooLarge } from "../http/body";

type LaunchHint = NonNullable<Awaited<ReturnType<LaunchHints["lookup"]>>>;
type LocateError =
  | { code: "REQUEST_FAILED"; cause: unknown }
  | { code: "HTTP_ERROR"; status: number }
  | BodyTooLarge
  | { code: "INVALID_RESPONSE" };

const page = z.object({ data: z.array(z.unknown()).max(1) });
const transaction = z.object({ tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });

async function requestPage(token: string, signal?: AbortSignal): Promise<Result<Buffer, LocateError>> {
  const timeout = AbortSignal.timeout(10_000);
  try {
    const response = await fetch(
      `${CLANKER_TOKENS_URL}?chainId=${BASE_CHAIN_ID}&type=all&includeMarket=false&limit=1&q=${token}`,
      {
        headers: { accept: "application/json" },
        credentials: "omit",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      },
    );
    if (!response.ok) return err({ code: "HTTP_ERROR", status: response.status });
    if (!response.body) return err({ code: "INVALID_RESPONSE" });
    return await readBounded(response.body, 1_000_000);
  } catch (cause) {
    return err({ code: "REQUEST_FAILED", cause });
  }
}

/** Ask the public index where a V0 or V1 token was launched. An unknown or newer token has no location. */
export async function locateLaunch(
  token: string,
  signal?: AbortSignal,
): Promise<Result<Option<LaunchHint>, LocateError>> {
  const bytes = await requestPage(token, signal);
  if (bytes.kind === "error") return bytes;
  const json = parseJson(new TextDecoder().decode(bytes.value));
  const decoded = page.safeParse(json.kind === "some" ? json.value : undefined);
  if (!decoded.success) return err({ code: "INVALID_RESPONSE" });
  for (const raw of decoded.data.data) {
    const identity = decodeClankerIdentity(raw);
    const launch = transaction.safeParse(raw);
    if (
      identity.kind === "some" &&
      identity.value.address.toLowerCase() === token.toLowerCase() &&
      launch.success &&
      (identity.value.version === "v0" || identity.value.version === "v1")
    ) {
      // Runtime hexadecimal validation above establishes the template literal type.
      return ok(some({ factory: identity.value.factory, txHash: launch.data.tx_hash as `0x${string}` }));
    }
  }
  return ok(none());
}

/** The shared readers keep only an error's message, so the message says what went wrong. */
function lookupError(error: LocateError): Error {
  const message = `Launch locator failed: ${error.code}`;
  switch (error.code) {
    case "REQUEST_FAILED": {
      const reason = error.cause instanceof Error ? error.cause.message : String(error.cause);
      return new Error(`${message} (${reason})`, { cause: error.cause });
    }
    case "HTTP_ERROR":
      return new Error(`${message} (${error.status})`);
    case "BODY_TOO_LARGE":
    case "INVALID_RESPONSE":
      return new Error(message);
  }
}

/**
 * A public index supplies only a receipt locator; shared readers prove provenance on chain.
 * The frontend implements `LaunchHints` too, and its contract is that a failed lookup rejects. A failure isn't kept.
 */
export function createLaunchHints(signal?: AbortSignal): LaunchHints {
  const cache = new Map<string, Option<LaunchHint>>();
  return {
    forget: (token) => {
      cache.delete(token.toLowerCase());
    },
    async lookup(token) {
      const key = token.toLowerCase();
      let hint = cache.get(key);
      if (!hint) {
        const located = await locateLaunch(token, signal);
        if (located.kind === "error") return Promise.reject(lookupError(located.error));
        hint = located.value;
        cache.set(key, hint);
      }
      return hint.kind === "some" ? hint.value : undefined;
    },
  };
}
