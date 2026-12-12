import { jsonResponse } from "../../../src/fusion/live/server/http";
import { forwardRpc, readRpcRequest } from "../../../src/fusion/live/server/rpcProxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const failures = {
  INVALID_REQUEST: { status: 400, message: "Invalid read-only RPC request." },
  RPC_CAPACITY: { status: 429, message: "Read capacity reached. Retry shortly." },
  RPC_UNAVAILABLE: { status: 502, message: "RPC provider temporarily unavailable." },
  RPC_TIMEOUT: { status: 504, message: "RPC provider timed out." },
};

function failure(code: keyof typeof failures): Response {
  const { status, message } = failures[code];
  return jsonResponse({ code, error: message }, status);
}

let inFlight = 0;
let windowStart = 0;
let reads = 0;

function readBudget(): number {
  const value = Number(process.env.RPC_READS_PER_MINUTE ?? 24000);
  return Number.isSafeInteger(value) && value >= 1000 && value <= 1_000_000 ? value : 24000;
}

export async function POST(request: Request): Promise<Response> {
  const parsed = await readRpcRequest(request);
  if (parsed.kind === "error") return failure(parsed.error);

  const now = Date.now();
  if (now - windowStart >= 60_000) { windowStart = now; reads = 0; }
  const count = parsed.value.ids.size;
  if (inFlight >= 12 || reads + count > readBudget()) return failure("RPC_CAPACITY");

  reads += count;
  inFlight++;
  try {
    const result = await forwardRpc(parsed.value, request.signal);
    return result.kind === "error" ? failure(result.error) : jsonResponse(result.value);
  } finally {
    inFlight--;
  }
}
