import { FetchRequest, JsonRpcProvider } from "ethers";
import { configuredRpc, loadDeployment, serverSettings } from "../../../../src/fusion/live/server/config";
import { jsonResponse } from "../../../../src/fusion/live/server/http";
import { buildPlan } from "../../../../src/fusion/live/server/clanker-planner.cjs";
import abis from "../../../../src/fusion/live/server/clanker-planner-abis.json";
import { clankerLimiter, ClankerLimitError, readClankerJson } from "../../../../src/fusion/live/server/clanker-limits";
import {
  ClankerInputError,
  nativePlanFromClankerPlanner,
  parseClankerPrepareRequest,
} from "../../../../src/fusion/live/venues/clanker-protocol";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** No user-provided endpoints, paths, deployment addresses, signer or write RPC. */
export async function POST(request: Request): Promise<Response> {
  let release: (() => void) | undefined;
  let provider: JsonRpcProvider | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: (() => void) | undefined;
  let task: Promise<Record<string, unknown>> | undefined;
  try {
    release = clankerLimiter.acquire(request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "direct");
    const body = await readClankerJson(request);
    const config = serverSettings();
    const manifest = await loadDeployment(config, "clanker");
    const parsed = parseClankerPrepareRequest(body, manifest);
    const rpc = new FetchRequest(configuredRpc(config));
    rpc.timeout = config.RPC_REQUEST_TIMEOUT_MS;
    provider = new JsonRpcProvider(rpc, undefined, { batchMaxCount: config.CLANKER_BATCH_MAX_COUNT });
    let cancelled = false;
    let rejectAbort: (reason: Error) => void = () => undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    listener = () => {
      cancelled = true;
      rejectAbort(
        new ClankerLimitError(
          "Launch preparation was cancelled or timed out. Retry with the same finalized inputs.",
          408,
          0,
        ),
      );
      provider?.destroy();
    };
    request.signal.addEventListener("abort", listener, { once: true });
    timer = setTimeout(listener, config.CLANKER_PREPARE_TIMEOUT_MS);
    if (request.signal.aborted) listener();
    task = buildPlan({
      provider,
      config: parsed.config,
      manifest,
      artifactLoader: async (name) => {
        const abi = abis[name as keyof typeof abis];
        if (!abi) throw new Error("Unrecognized fixed planner ABI.");
        return { abi };
      },
      onProgress: () => {
        if (cancelled || request.signal.aborted)
          throw new ClankerLimitError("Launch preparation was cancelled.", 408, 0);
      },
    });
    // Hold the lease until work actually stops, including an RPC completing after a response timeout.
    const free = release;
    task.then(free, free);
    release = undefined;
    const raw = await Promise.race([task, abortPromise]);
    if (cancelled) throw new ClankerLimitError("Launch preparation was cancelled.", 408, 0);
    const plan = nativePlanFromClankerPlanner(raw, manifest, parsed);
    return jsonResponse({ schemaVersion: 1, plan });
  } catch (error) {
    if (error instanceof ClankerLimitError) {
      const response = jsonResponse({ error: { code: "CLANKER_LIMIT", message: error.message } }, error.status);
      if (error.retryAfter) response.headers.set("retry-after", String(error.retryAfter));
      return response;
    }
    if (error instanceof ClankerInputError)
      return jsonResponse({ error: { code: error.code, message: error.message } }, 400);
    const message = error instanceof Error ? error.message : "";
    if (/^No cccc salt found in/.test(message))
      return jsonResponse(
        {
          error: {
            code: "SALT_SEARCH_EXHAUSTED",
            message:
              "No valid native address was found within the bounded search. Increase venueOptions.miningStartNonce by the attempts used and retry.",
          },
        },
        422,
      );
    if (
      /^(Deployment is not configured\.|Deployment venue does not match this package\.$|Deployment contains placeholder addresses\.$|A confirmed deploymentBlock is required for factory discovery\.$|RPC_URL is not configured on the server\.$|Unsupported RPC protocol\.$)/.test(
        message,
      )
    )
      return jsonResponse({ error: { code: "DEPLOYMENT_NOT_CONFIGURED", message } }, 503);
    if (
      /^(Ordinary fee is below the native positive protocol floor|Native protocol charge exceeds the ordinary total fee|maxQuote must cover the launch quoteBudget plus basket acquisition)/.test(
        message,
      )
    )
      return jsonResponse({ error: { code: "CLANKER_POLICY", message } }, 400);
    // Do not expose RPC credentials, provider request bodies or server filesystem paths.
    return jsonResponse(
      {
        error: {
          code: "CLANKER_PREPARATION_FAILED",
          message:
            "Native launch preparation failed. Check the configured deployment/RPC and native policy, then retry. No transaction was submitted.",
        },
      },
      422,
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (listener) request.signal.removeEventListener("abort", listener);
    provider?.destroy();
    release?.();
  }
}
