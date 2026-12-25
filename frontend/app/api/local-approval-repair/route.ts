import { serviceFetch, serviceOrigin } from "../../../src/fusion/catalog/service";
import { baseFork } from "../../../../packages/fusion-read/src/baseFork";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { isHexString } from "ethers";
import { evidenceName, inspectApproval, validRemoval, validStageRemoval } from "../../../src/fusion/live/approvalProof";
import { configuredRpc, loadApplicationDeployment } from "../../../src/fusion/live/server/config";
import { jsonResponse } from "../../../src/fusion/live/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function localRequest(request: Request): boolean {
  // Next can normalize the URL hostname. Host retains the browser's authority.
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  const protocol = new URL(request.url).protocol;
  return (
    !!host &&
    /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host) &&
    (protocol === "http:" || protocol === "https:") &&
    request.headers.get("sec-fetch-site") === "same-origin" &&
    (origin === null || origin === protocol + "//" + host)
  );
}

export async function GET(request: Request): Promise<Response> {
  if (process.env.APP_ENV === "stage") {
    const url = new URL(request.url);
    const origin = process.env.PUBLIC_APP_ORIGIN;
    const hash = url.searchParams.get("hash");
    if (
      !origin ||
      url.origin !== origin ||
      request.headers.get("sec-fetch-site") !== "same-origin" ||
      (request.headers.has("origin") && request.headers.get("origin") !== origin)
    )
      return new Response(null, { status: 403 });
    if (url.searchParams.size !== 1 || !isHexString(hash, 32)) return new Response(null, { status: 400 });
    try {
      const target = new URL("/api/v1/approval-removal/" + hash, serviceOrigin());
      const response = await serviceFetch(fetch, target, { method: "GET", signal: AbortSignal.timeout(14000) });
      if (!response.ok) return new Response(null, { status: response.status === 404 ? 404 : 409 });
      const proof: unknown = await response.json();
      if (!validStageRemoval(proof) || proof.hash !== hash) return new Response(null, { status: 409 });
      return jsonResponse(proof);
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  if (process.env.APP_ENV !== undefined) return new Response(null, { status: 404 });
  const params = new URL(request.url).searchParams;
  const hash = params.get("hash");
  if (!localRequest(request)) return jsonResponse({ code: "LOCAL_ONLY" }, 403);
  if (params.size !== 1 || !isHexString(hash, 32)) return jsonResponse({ code: "INVALID_HASH" }, 400);

  try {
    const directory = process.env.DEMO_STATE_DIR;
    const browserFixture =
      directory === "/fixture" || basename(process.env.FUSION_DEPLOYMENT_FILE ?? "") === "manifest.json";
    if (
      browserFixture &&
      (!directory ||
        !isAbsolute(directory) ||
        process.env.FUSION_DEPLOYMENT_FILE !== join(directory, "manifest.json") ||
        process.env.FUSION_BASE_FORK_FILE !== join(directory, "base-pin.json") ||
        process.env.RPC_URL !== "http://127.0.0.1:18546")
    )
      return jsonResponse({ code: "WRONG_BROWSER_FIXTURE" }, 409);
    if (!directory || !isAbsolute(directory)) return jsonResponse({ code: "WRONG_BROWSER_FIXTURE" }, 409);
    const file = join(directory, evidenceName(hash));
    const proof: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!validRemoval(proof) || proof.hash !== hash) return jsonResponse({ code: "INVALID_EVIDENCE" }, 409);
    const deployment = await loadApplicationDeployment();
    if (!("issuanceModel" in deployment)) return jsonResponse({ code: "NOT_LOCAL" }, 403);
    const indexedPreset =
      process.env.DEMO_INDEXED_PRESET === "1" &&
      process.env.FUSION_BASE_FORK_FILE === "/demo/fork.json" &&
      process.env.FUSION_DEPLOYMENT_FILE === "/demo/indexed.json";
    if (
      (browserFixture && deployment.executionVersion !== 6) ||
      (deployment.executionVersion === 6 && !browserFixture && !indexedPreset)
    )
      return jsonResponse({ code: "WRONG_BROWSER_FIXTURE" }, 409);
    const checked = await inspectApproval(configuredRpc(), deployment, proof, { kind: "removed", proof }, baseFork());
    if (checked.kind === "error") return jsonResponse({ code: checked.error }, 409);
    // Return only validated fields, never arbitrary contents of an operator file.
    const removal =
      proof.mode === "sole-queued"
        ? { mode: proof.mode, rpcResult: proof.rpcResult, poolBefore: proof.poolBefore, poolAfter: proof.poolAfter }
        : { mode: proof.mode, droppedHash: proof.droppedHash };
    return jsonResponse({ ...checked.value, status: "removed", ...removal, nextNonce: proof.nextNonce });
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return jsonResponse({ code: "EVIDENCE_UNAVAILABLE" }, missing ? 404 : 503);
  }
}
