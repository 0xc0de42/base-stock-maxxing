import { assertNever } from "@fusion/catalog-contracts";
import { parseJson } from "../../../../packages/http/src/body";
import { createHttpClient, type HttpError } from "../../../../packages/http/src/client";
import { ANVIL_CHAIN_ID, IDENTITY_STORED_MAX_BYTES, IDENTITY_UPLOAD_TIMEOUT_MS } from "../../config/constants";
import type { IndexCreateInput } from "./types";

const identityPath = /^\/api\/identity\/[a-f0-9]{64}$/;
const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The local store issues a single canonical URI even when the browser uses a loopback alias. */
export function validStoredIdentity(uri: unknown, origin: string, chainId: number): uri is string {
  if (chainId !== ANVIL_CHAIN_ID || typeof uri !== "string") return false;
  try {
    const stored = new URL(uri);
    const app = new URL(origin);
    if (!identityPath.test(stored.pathname) || uri !== stored.origin + stored.pathname) return false;
    if (stored.protocol !== "https:" && stored.protocol !== "http:") return false;
    return (
      stored.origin === app.origin ||
      (stored.protocol === app.protocol &&
        stored.port === app.port &&
        localHosts.has(stored.hostname) &&
        localHosts.has(app.hostname))
    );
  } catch {
    return false;
  }
}

/** Only the fork may use the app's HTTP metadata storage. Public deployments require HTTPS/IPFS. */
export function isForkMetadataUri(uri: string, chainId: number): boolean {
  if (chainId !== ANVIL_CHAIN_ID) return false;
  try {
    const url = new URL(uri);
    return (
      url.protocol === "http:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      identityPath.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/** The launch review shows this error's text. A lost connection and a reply that isn't JSON keep the browser's own. */
function uploadFailure(error: HttpError): unknown {
  switch (error.code) {
    case "NETWORK":
    case "INVALID_BODY":
      return error.cause;
    case "BODY_TOO_LARGE":
      return new Error("Invalid metadata storage response.");
    case "CANCELLED":
    case "TIMEOUT":
    case "STATUS":
      return new Error("Unable to store identity metadata.");
    default:
      return assertNever(error);
  }
}

/** Stores an identity that is too long for the chain and gives the launch its address instead. */
export async function resolveIndexIdentity(
  input: IndexCreateInput,
  chainId: number,
  signal?: AbortSignal,
): Promise<IndexCreateInput> {
  const uri = input.metadataURI;
  if (!uri || new TextEncoder().encode(uri).length <= 2048) return input;
  if (chainId !== ANVIL_CHAIN_ID)
    throw new Error("Publish this identity metadata to HTTPS or IPFS before launching on a public network.");
  const prefix = "data:application/json,";
  if (!uri.startsWith(prefix)) throw new Error("Metadata URL is too long.");
  const reply = await createHttpClient({ fetcher: fetch }).send({
    url: "/api/identity",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: decodeURIComponent(uri.slice(prefix.length)),
    timeoutMs: IDENTITY_UPLOAD_TIMEOUT_MS,
    maxBytes: IDENTITY_STORED_MAX_BYTES,
    signal,
  });
  if (reply.kind === "error") {
    signal?.throwIfAborted();
    throw uploadFailure(reply.error);
  }
  const { status, bytes } = reply.value;
  const json = parseJson(bytes);
  if (json.kind === "error") throw uploadFailure(json.error);
  const result = json.value;
  if (!result || typeof result !== "object") throw new Error("Invalid metadata storage response.");
  const value = result as Record<string, unknown>;
  if (status < 200 || status > 299)
    throw new Error(typeof value.error === "string" ? value.error : "Unable to store identity metadata.");
  if (!validStoredIdentity(value.uri, window.location.origin, chainId)) throw new Error("Invalid stored metadata URL.");
  return { ...input, metadataURI: value.uri };
}
