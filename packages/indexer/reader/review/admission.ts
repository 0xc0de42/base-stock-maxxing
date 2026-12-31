import { FetchRequest, JsonRpcProvider } from "./provider.cjs";
import type { ChildAnswers, ReviewPayload } from "../../../catalog-contracts/src/nested-review.js";
import type { IndexedVaultDeployment } from "../../../fusion-read/src/indexDeployment.js";
import { verifyVaultWiring } from "../../../fusion-read/src/vaultWiring.js";
import type { ReaderConfig } from "../manifest.js";
import { probeCandidate } from "./child.js";
import type { Review, ReviewStore } from "./store.js";

// Use the same pinned reader for all child probes in a draft. Cancel pending
// network reads at the request deadline, including concurrent contract calls.
function childProvider(config: ReaderConfig, signal: AbortSignal) {
  const request = new FetchRequest(config.rpcUrl);
  request.setThrottleParams({ maxAttempts: 1 });
  let budget = 8 * 1024 * 1024;
  request.getUrlFunc = async (input) => {
    const failed = { statusCode: 503, statusMessage: "Unavailable", headers: {}, body: null };
    if (!input.body || input.body.byteLength > 65536 || budget <= 0) return failed;
    const response = await fetch(config.rpcUrl, {
      method: "POST",
      body: new Uint8Array(input.body),
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return failed;
    }
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      budget -= chunk.byteLength;
      if (budget < 0) return failed;
      chunks.push(chunk);
    }
    return { statusCode: 200, statusMessage: "OK", headers: {}, body: Buffer.concat(chunks) };
  };
  return new JsonRpcProvider(request, 31337, { staticNetwork: true, batchMaxCount: 12, batchStallTime: 1 });
}

export async function admit(
  config: ReaderConfig,
  store: ReviewStore,
  task: Review,
  payload: Extract<ReviewPayload, { kind: "child" }>,
  signal: AbortSignal,
): Promise<ChildAnswers> {
  const reply: ChildAnswers = {
    draftDigest: payload.draftDigest,
    answers: payload.candidates.map(({ child, count }) => ({ child, count, admission: "unknown" })),
  };
  const [source] = config.manifest.sources;
  const { preview } = config.manifest;
  if (!preview || source.issuanceModel !== "clanker-vault" || source.routePolicyVersion === undefined) return reply;
  const manifest: IndexedVaultDeployment = {
    ...source,
    schemaVersion: 1,
    routePolicyVersion: source.routePolicyVersion,
    preview: preview.address,
  };
  const block = { number: Number(task.block_number), timestamp: Number(task.block_timestamp), hash: task.block_hash };
  const children = await store.children(task);
  if (children.kind === "error" || !children.value.size || signal.aborted) return reply;
  const provider = childProvider(config, signal);
  try {
    try {
      await verifyVaultWiring(provider, manifest, block.number, preview.codeHash);
    } catch (cause) {
      if (!(cause instanceof Error) || cause instanceof ReferenceError) throw cause;
      return reply;
    }
    const pending = payload.candidates.entries();
    await Promise.all(
      Array.from({ length: 2 }, async () => {
        for (const [index, { child, count, backing }] of pending) {
          if (signal.aborted) return;
          const found = children.value.get(child);
          if (!found) continue;
          const result = await probeCandidate(
            {
              address: found.vault,
              supply: found.supply,
              tokens: found.assets,
              tvl: backing.kind === "some" ? BigInt(backing.value) : 0n,
            },
            { provider, manifest, block, count, signal },
          );
          if (result.kind === "ok") reply.answers[index].admission = result.value;
        }
      }),
    );
    return reply;
  } finally {
    provider.destroy();
  }
}
