import { err, ok, type Result } from "@fusion/catalog-contracts";

/** The stable staging frontend alias (scripts/deploy/staging-policy.mts APP_ORIGIN; a CI test keeps them equal). */
export const STAGING_APP_ORIGIN = "https://fusion-stg.vercel.app";

/**
 * Where a batch reads the app configuration, artwork and simulations, and which
 * wallet RPC that app must advertise. Writes always go to the local RPC_URL.
 */
export type BatchEndpoint =
  | { kind: "local"; origin: URL; wallet: string }
  | { kind: "staging"; origin: URL; wallet: string };

function loopback(value: string | undefined): URL | undefined {
  if (!value || !/^http:\/\/127\.0\.0\.1:[0-9]{4,5}$/.test(value)) return undefined;
  return new URL(value);
}

function httpsOrigin(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && url.origin === value && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname)
      ? url : undefined;
  } catch { return undefined; }
}

export function batchEndpoint(env: Readonly<Record<string, string | undefined>>): Result<BatchEndpoint, "BATCH_ENDPOINT_INVALID"> {
  const rpc = loopback(env.RPC_URL);
  if (!rpc) return err("BATCH_ENDPOINT_INVALID");
  if (env.ENV === "STAGING") {
    const wallet = httpsOrigin(env.DEMO_WALLET_RPC_ORIGIN);
    if (env.APP_ENV !== "stage" || env.FRONTEND_URL !== STAGING_APP_ORIGIN || !wallet || wallet.origin === STAGING_APP_ORIGIN)
      return err("BATCH_ENDPOINT_INVALID");
    return ok({ kind: "staging", origin: new URL(STAGING_APP_ORIGIN), wallet: wallet.origin });
  }
  const origin = loopback(env.FRONTEND_URL);
  if (!origin || env.DEMO_WALLET_RPC_ORIGIN !== undefined || origin.origin === rpc.origin) return err("BATCH_ENDPOINT_INVALID");
  return ok({ kind: "local", origin, wallet: rpc.origin });
}
