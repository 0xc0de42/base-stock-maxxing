import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isHexString } from "ethers";
import { z } from "zod";
import { baseFork } from "../../../../../packages/fusion-read/src/baseFork";
import {
  APPROVAL_PROOF_UPSTREAM_MAX_BYTES,
  APPROVAL_PROOF_UPSTREAM_TIMEOUT_MS,
  STRATEGY_RPC,
} from "../../../config/constants";
import { frontendEnv, type FrontendEnv, type FrontendEnvSource, type LocalFrontendEnv } from "../../../config/env";
import { serviceClient } from "../../catalog/service";
import { evidenceName, inspectApproval, validRemoval, validStageRemoval } from "../approvalProof";
import { loadApplicationConfiguration } from "./config";
import { jsonResponse } from "./http";

type StageFrontendEnv = Extract<FrontendEnv, { APP_ENV: "stage" }>;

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

/** Passes on the removal that the gateway of the stage deployment has verified. */
async function stageRemoval(
  request: Request,
  config: StageFrontendEnv,
  settings: FrontendEnvSource,
): Promise<Response> {
  const url = new URL(request.url);
  const origin = config.PUBLIC_APP_ORIGIN;
  const hash = url.searchParams.get("hash");
  if (
    url.origin !== origin ||
    request.headers.get("sec-fetch-site") !== "same-origin" ||
    (request.headers.has("origin") && request.headers.get("origin") !== origin)
  )
    return new Response(null, { status: 403 });
  if (url.searchParams.size !== 1 || !isHexString(hash, 32)) return new Response(null, { status: 400 });
  const reply = await serviceClient(fetch, settings).read(
    {
      url: "/api/v1/approval-removal/" + hash,
      method: "GET",
      timeoutMs: APPROVAL_PROOF_UPSTREAM_TIMEOUT_MS,
      maxBytes: APPROVAL_PROOF_UPSTREAM_MAX_BYTES,
    },
    // Any JSON is accepted here, because a wrong proof has its own answer below.
    z.unknown(),
  );
  if (reply.kind === "error") {
    if (reply.error.code !== "STATUS") return new Response(null, { status: 503 });
    return new Response(null, { status: reply.error.status === 404 ? 404 : 409 });
  }
  const proof = reply.value;
  if (!validStageRemoval(proof) || proof.hash !== hash) return new Response(null, { status: 409 });
  return jsonResponse(proof);
}

/** Checks the operator's evidence file against the local fork before it reports the approval as removed. */
async function localRemoval(hash: string, config: LocalFrontendEnv): Promise<Response> {
  try {
    const directory = config.DEMO_STATE_DIR;
    const browserFixture = directory === "/fixture" || basename(config.FUSION_DEPLOYMENT_FILE) === "manifest.json";
    if (
      browserFixture &&
      (config.FUSION_DEPLOYMENT_FILE !== join(directory, "manifest.json") ||
        config.FUSION_BASE_FORK_FILE !== join(directory, "base-pin.json") ||
        config.RPC_URL !== STRATEGY_RPC)
    )
      return jsonResponse({ code: "WRONG_BROWSER_FIXTURE" }, 409);
    const file = join(directory, evidenceName(hash));
    const proof: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!validRemoval(proof) || proof.hash !== hash) return jsonResponse({ code: "INVALID_EVIDENCE" }, 409);
    const loaded = await loadApplicationConfiguration(config);
    if (loaded.kind === "error") return jsonResponse({ code: "EVIDENCE_UNAVAILABLE" }, 503);
    const deployment = loaded.value;
    if (!("issuanceModel" in deployment)) return jsonResponse({ code: "NOT_LOCAL" }, 403);
    const indexedPreset =
      config.DEMO_INDEXED_PRESET === "1" &&
      config.FUSION_BASE_FORK_FILE === "/demo/fork.json" &&
      config.FUSION_DEPLOYMENT_FILE === "/demo/indexed.json";
    const indexed = deployment.executionVersion !== 2 && deployment.routePolicyVersion === 1;
    if (browserFixture ? !indexed : deployment.executionVersion === 6 && !indexedPreset)
      return jsonResponse({ code: "WRONG_BROWSER_FIXTURE" }, 409);
    const pin = baseFork(config.FUSION_BASE_FORK_FILE);
    const checked = await inspectApproval(config.RPC_URL, deployment, proof, { kind: "removed", proof }, pin);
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

/** Tells the browser whether an operator removed its approval transaction. Refused settings release nothing. */
export function createApprovalRemoval(
  settings: FrontendEnvSource = frontendEnv,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const loaded = settings();
    const config = loaded.kind === "ok" ? loaded.value : undefined;
    if (config?.APP_ENV === "stage") return stageRemoval(request, config, settings);
    if (config?.APP_ENV !== undefined) return new Response(null, { status: 404 });
    const params = new URL(request.url).searchParams;
    const hash = params.get("hash");
    if (!localRequest(request)) return jsonResponse({ code: "LOCAL_ONLY" }, 403);
    if (params.size !== 1 || !isHexString(hash, 32)) return jsonResponse({ code: "INVALID_HASH" }, 400);
    if (!config) return jsonResponse({ code: "WRONG_BROWSER_FIXTURE" }, 409);
    return localRemoval(hash, config);
  };
}
