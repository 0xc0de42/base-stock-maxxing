import { err, none, ok, type Option, type Result } from "../../packages/catalog-contracts/src/result.js";
import { isRecord, type CheckError } from "./vercel-api.mjs";

export type StagingConfiguration = { chainId: 31337; walletRpcUrl: string };

export function stagingConfiguration(value: unknown): Result<StagingConfiguration, CheckError> {
  if (!isRecord(value) || value.configured !== true || !isRecord(value.manifest) || value.manifest.chainId !== 31337)
    return err({ code: "STAGING_CONFIGURATION_INVALID" });
  // Existing wallet integration consumes this public field. A missing URL would leave wallet access unusable.
  if (typeof value.localWalletRpc !== "string") return err({ code: "STAGING_WALLET_RPC_MISSING" });
  try {
    const url = new URL(value.localWalletRpc);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
      return err({ code: "STAGING_WALLET_RPC_INVALID" });
    return ok({ chainId: 31337, walletRpcUrl: url.href });
  } catch {
    return err({ code: "STAGING_WALLET_RPC_INVALID" });
  }
}

export function stagingHealth(value: unknown): Result<void, CheckError> {
  return isRecord(value) && value.status === "ok" && value.catalogProtocolVersion === 1
    ? ok(undefined) : err({ code: "STAGING_BACKEND_NOT_READY" });
}

export function stagingChain(value: unknown): Result<void, CheckError> {
  return isRecord(value) && value.jsonrpc === "2.0" && value.id === 1
    && value.result === "0x7a69" && value.error === undefined
    ? ok(undefined) : err({ code: "STAGING_CHAIN_MISMATCH" });
}

/** Origin-scoped headers only. No bypass cookie, query parameter, or redirect forwarding. */
export function automationHeaders(origin: string, requestUrl: string, secret: Option<string>): Record<string, string> {
  if (secret.kind === "some" && new URL(requestUrl).origin === origin)
    return { "x-vercel-protection-bypass": secret.value };
  return {};
}

export async function requestJson(
  url: string, origin: string, secret: Option<string>, method: "GET" | "POST" = "GET",
): Promise<Result<unknown, CheckError>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(url, {
      method, redirect: "manual", signal: controller.signal,
      headers: { accept: "application/json", ...automationHeaders(origin, url, secret),
        ...(method === "POST" ? { "content-type": "application/json" } : {}) },
      ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) } : {}),
    });
    if (!response.ok) return err({ code: "STAGING_HTTP_FAILED", status: response.status });
    if (!response.headers.get("content-type")?.toLowerCase().includes("application/json"))
      return err({ code: "STAGING_JSON_RESPONSE_REQUIRED" });
    const value: unknown = await response.json();
    return ok(value);
  } catch {
    return err({ code: "STAGING_REQUEST_FAILED" });
  } finally {
    clearTimeout(timer);
  }
}

export async function probeStagingHttp(origin: string, secret: Option<string>): Promise<Result<void, CheckError>> {
  const config = await requestJson(`${origin}/api/config`, origin, secret);
  if (config.kind === "error") return config;
  const validated = stagingConfiguration(config.value);
  if (validated.kind === "error") return validated;
  const health = await requestJson(`${origin}/api/v1/health`, origin, secret);
  if (health.kind === "error") return health;
  const healthy = stagingHealth(health.value);
  if (healthy.kind === "error") return healthy;
  const chain = await requestJson(`${origin}/api/rpc`, origin, secret, "POST");
  if (chain.kind === "error") return chain;
  const correctChain = stagingChain(chain.value);
  if (correctChain.kind === "error") return correctChain;
  // Wallet RPC is a separate public endpoint. Never send the Vercel credential to it.
  const wallet = await requestJson(validated.value.walletRpcUrl, origin, none(), "POST");
  if (wallet.kind === "error") return wallet;
  return stagingChain(wallet.value);
}
