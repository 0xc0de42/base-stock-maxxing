import { assertNever, err, none, ok, some, type Option, type Result } from "@fusion/catalog-contracts";
import { parseJson } from "../../../../packages/http/src/body";
import { createHttpClient, type HttpError } from "../../../../packages/http/src/client";
import { ANVIL_CHAIN_ID, IDENTITY_STORED_MAX_BYTES, IDENTITY_UPLOAD_TIMEOUT_MS } from "../../config/constants";
import { errorMessage, type InputFailure } from "../live/units";
import type { IndexCreateInput } from "./types";

const identityPath = /^\/api\/identity\/[a-f0-9]{64}$/;
const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parseUrl(text: string): Option<URL> {
  try {
    return some(new URL(text));
    // expected: the parser's only failure is text that isn't an absolute URL, and `none` says that.
  } catch {
    return none();
  }
}

/** The local store issues a single canonical URI even when the browser uses a loopback alias. */
export function validStoredIdentity(uri: unknown, origin: string, chainId: number): uri is string {
  if (chainId !== ANVIL_CHAIN_ID || typeof uri !== "string") return false;
  const storedUrl = parseUrl(uri);
  const appUrl = parseUrl(origin);
  if (storedUrl.kind === "none" || appUrl.kind === "none") return false;
  const stored = storedUrl.value;
  const app = appUrl.value;
  if (!identityPath.test(stored.pathname) || uri !== stored.origin + stored.pathname) return false;
  if (stored.protocol !== "https:" && stored.protocol !== "http:") return false;
  return (
    stored.origin === app.origin ||
    (stored.protocol === app.protocol &&
      stored.port === app.port &&
      localHosts.has(stored.hostname) &&
      localHosts.has(app.hostname))
  );
}

/** Only the fork may use the app's HTTP metadata storage. Public deployments require HTTPS/IPFS. */
export function isForkMetadataUri(uri: string, chainId: number): boolean {
  if (chainId !== ANVIL_CHAIN_ID) return false;
  const parsed = parseUrl(uri);
  if (parsed.kind === "none") return false;
  const url = parsed.value;
  return (
    url.protocol === "http:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    identityPath.test(url.pathname)
  );
}

type IdentityFailure = InputFailure<
  "PUBLIC_NETWORK" | "METADATA_TOO_LONG" | "CANCELLED" | "UPLOAD_FAILED" | "UPLOAD_REFUSED" | "INVALID_RESPONSE"
>;
const NOT_STORED = "Unable to store identity metadata.";
const invalidResponse = (message = "Invalid metadata storage response.") =>
  err<IdentityFailure>({ code: "INVALID_RESPONSE", message });

/** A lost connection and a reply that isn't JSON keep the browser's own text. */
function uploadFailure(error: HttpError) {
  switch (error.code) {
    case "NETWORK":
      return err<IdentityFailure>({ code: "UPLOAD_FAILED", message: errorMessage(error.cause) });
    case "INVALID_BODY":
      return invalidResponse(errorMessage(error.cause));
    case "BODY_TOO_LARGE":
      return invalidResponse();
    case "CANCELLED":
      return err<IdentityFailure>({ code: "CANCELLED", message: NOT_STORED });
    case "TIMEOUT":
    case "STATUS":
      return err<IdentityFailure>({ code: "UPLOAD_FAILED", message: NOT_STORED });
    default:
      return assertNever(error);
  }
}

/** Stores an identity that is too long for the chain and gives the launch its address instead. */
export async function resolveIndexIdentity(
  input: IndexCreateInput,
  chainId: number,
  signal?: AbortSignal,
): Promise<Result<IndexCreateInput, IdentityFailure>> {
  const uri = input.metadataURI;
  if (!uri || new TextEncoder().encode(uri).length <= 2048) return ok(input);
  if (chainId !== ANVIL_CHAIN_ID)
    return err({
      code: "PUBLIC_NETWORK",
      message: "Publish this identity metadata to HTTPS or IPFS before launching on a public network.",
    });
  const prefix = "data:application/json,";
  if (!uri.startsWith(prefix)) return err({ code: "METADATA_TOO_LONG", message: "Metadata URL is too long." });
  const reply = await createHttpClient({ fetcher: fetch }).send({
    url: "/api/identity",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: decodeURIComponent(uri.slice(prefix.length)),
    timeoutMs: IDENTITY_UPLOAD_TIMEOUT_MS,
    maxBytes: IDENTITY_STORED_MAX_BYTES,
    signal,
  });
  if (reply.kind === "error") return uploadFailure(reply.error);
  const { status, bytes } = reply.value;
  const json = parseJson(bytes);
  if (json.kind === "error") return uploadFailure(json.error);
  const result = json.value;
  if (!result || typeof result !== "object") return invalidResponse();
  const value = result as Record<string, unknown>;
  if (status < 200 || status > 299)
    return err({
      code: "UPLOAD_REFUSED",
      message: typeof value.error === "string" ? errorMessage({ message: value.error }) : NOT_STORED,
    });
  if (!validStoredIdentity(value.uri, window.location.origin, chainId))
    return invalidResponse("Invalid stored metadata URL.");
  return ok({ ...input, metadataURI: value.uri });
}
