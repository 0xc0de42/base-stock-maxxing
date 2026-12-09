import { FetchRequest, JsonRpcProvider } from "ethers";
import { getDeployment, configuredRpc } from "../../../../src/fusion/live/server/config";
import { jsonResponse, limitedJson } from "../../../../src/fusion/live/server/http";
import { prepareBankrLaunch } from "../../../../src/fusion/live/server/bankr-plan";
import { BankrInputError } from "../../../../src/fusion/live/venues/bankr-protocol";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 45;
let active = 0;

export async function POST(request: Request): Promise<Response> {
  if (active >= 4) return jsonResponse({ error: { code: "BANKR_BUSY", message: "Native preparation is busy; retry shortly." } }, 429);
  active++;
  let releasePending = true, provider: JsonRpcProvider | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => { if (releasePending) { releasePending = false; active--; } };
  let abort: (() => void) | undefined;
  try {
    const raw = await limitedJson(request, 32768);
    const manifest = await getDeployment("bankr");
    const transport = new FetchRequest(configuredRpc()); transport.timeout = 8000;
    const reader = new JsonRpcProvider(transport, undefined, { batchMaxCount: 25 }); provider = reader;
    const aborted = new Promise<never>((_, reject) => {
      abort = () => { reader.destroy(); reject(new Error("Bankr preparation cancelled or timed out")); };
      request.signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(abort, 30000);
      if (request.signal.aborted) abort();
    });
    const task = prepareBankrLaunch(reader, manifest, raw);
    // Timed-out RPC work keeps its concurrency lease until it actually stops.
    task.then(release, release);
    const result = await Promise.race([task, aborted]);
    return jsonResponse(result);
  } catch (error) {
    if (error instanceof BankrInputError) return jsonResponse({ error: { code: error.code, message: error.message } }, 400);
    const message = error instanceof Error ? error.message : "";
    if (/not configured|unavailable|placeholder|deployment.*missing/i.test(message)) return jsonResponse({ error: {
      code: "BANKR_NOT_CONFIGURED", message: "A confirmed Bankr Fusion deployment and read RPC must be configured before preparing a launch." } }, 503);
    if (/Cross-origin|Expected application\/json|Request is too large|Request body is missing|Unexpected token|JSON/.test(message))
      return jsonResponse({ error: { code: "INVALID_BANKR_REQUEST", message: "Use a same-origin bounded JSON request." } }, 400);
    return jsonResponse({ error: { code: "BANKR_PREPARATION_FAILED", message: "Native preparation failed or timed out. Check the configured Bankr policy, pricing attestation and read RPC. No transaction was submitted." } }, 422);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) request.signal.removeEventListener("abort", abort);
    provider?.destroy();
    // A task with an allocated provider releases on settlement; earlier failures release here.
    if (!provider) release();
  }
}
