import type { IndexCreateInput } from "./types";

/** Only the fork may use the app's HTTP metadata storage. Public deployments require HTTPS/IPFS. */
export function isForkMetadataUri(uri: string, chainId: number): boolean {
  if (chainId !== 31337) return false;
  try {
    const url = new URL(uri);
    return url.protocol === "http:" && !url.username && !url.password && !url.search && !url.hash && /^\/api\/identity\/[a-f0-9]{64}$/.test(url.pathname);
  } catch { return false; }
}
export async function resolveIndexIdentity(input: IndexCreateInput, chainId: number, signal?: AbortSignal): Promise<IndexCreateInput> {
  const uri = input.metadataURI;
  if (!uri || new TextEncoder().encode(uri).length <= 2048) return input;
  if (chainId !== 31337) throw new Error("Publish this identity metadata to HTTPS or IPFS before launching on a public network.");
  const prefix = "data:application/json,";
  if (!uri.startsWith(prefix)) throw new Error("Metadata URL is too long.");
  const response = await fetch("/api/identity", { method: "POST", headers: { "content-type": "application/json" },
    body: decodeURIComponent(uri.slice(prefix.length)), signal });
  const result: unknown = await response.json();
  if (!result || typeof result !== "object") throw new Error("Invalid metadata storage response.");
  const value = result as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof value.error === "string" ? value.error : "Unable to store identity metadata.");
  if (typeof value.uri !== "string" || new URL(value.uri).origin !== window.location.origin || !/^\/api\/identity\/[a-f0-9]{64}$/.test(new URL(value.uri).pathname)) throw new Error("Invalid stored metadata URL.");
  return { ...input, metadataURI: value.uri };
}
