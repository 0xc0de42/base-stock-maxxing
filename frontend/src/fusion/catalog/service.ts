import { splitFrontend } from "../../../../packages/fusion-read/src/splitConfig";
import { decodeRuntime } from "../../../../packages/fusion-read/src/publicRuntime";

export function serviceOrigin() {
  return process.env.APP_ENV === undefined ? process.env.CATALOG_BACKEND_URL : process.env.BACKEND_URL;
}

export async function serviceFetch(fetcher: typeof fetch, url: URL, options: RequestInit) {
  if (process.env.APP_ENV === undefined) return fetcher(url, options);
  const parsed = splitFrontend(process.env);
  if (
    parsed.kind === "error" ||
    parsed.value.BACKEND_URL !== url.origin ||
    !url.pathname.startsWith("/api/v1/")
  )
    return Response.json({ code: "INVALID_SERVICE_CONFIG" }, { status: 503 });
  const config = parsed.value;
  const token =
    config.APP_ENV === "dev"
      ? config.BACKEND_SERVICE_TOKEN
      : await (await import("@vercel/oidc")).getVercelOidcToken();
  const headers = new Headers(options.headers);
  headers.delete("cookie");
  headers.set("authorization", "Bearer " + token);
  return fetcher(url, { ...options, headers, redirect: "error", credentials: "omit", cache: "no-store" });
}

export async function remoteRuntime() {
  const response = await serviceFetch(fetch, new URL("/api/v1/runtime", serviceOrigin()), {
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error("Runtime unavailable");
  const { readJson } = await import("./load-proxy.js");
  const result = decodeRuntime(await readJson(response, 1_000_000));
  if (result.kind === "error") throw new Error("Invalid runtime");
  return result.value;
}
