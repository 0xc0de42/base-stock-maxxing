import { AbiCoder, Contract, JsonRpcProvider, keccak256 } from "ethers";
import { z } from "zod";
import { addressSchema, err, ok, type Option, type RouteRequest, type RouteStatus } from "@fusion/catalog-contracts";
import { INDEX_FACTORY_ABI, ROUTE_TUPLE } from "../../../../packages/fusion-read/src/indexAbi";
import { encodeExecutionRoute } from "../../../../packages/fusion-read/src/executionRoutes";
import type { BlockRef } from "../../../../packages/fusion-read/src/types";
import { indexedFork } from "../../assets/indexedFork";
import { loadDepositDeployment } from "../../assets/deployment";
import type { ClankerLaunch, IndexResult } from "../indexer/contract";
import { discoverRoute } from "./discovery";
import type { RouteReads } from "./sweep";

const policyAbi = [
  "function routePolicyVersion() view returns(uint256)", "function verifier() view returns(address)",
  "function routeDigest(address) view returns(bytes32)", "function assetKind(address) view returns(uint8)",
  `function registerRoute(address,address,${ROUTE_TUPLE},uint256,uint256)`,
];
const nodeInfo = z.object({ forkConfig: z.object({ forkBlockNumber: z.coerce.number().int().positive() }) });
const wrong = { status: "unavailable", reason: "WRONG_DEPLOYMENT" } as const;
const retry = { status: "retry", reason: "RPC_FAILURE" } as const;
const same = (a: string,b: string) => a.toLowerCase() === b.toLowerCase();
type Lookup = (address: string) => Promise<IndexResult<Option<ClankerLaunch>>>;

export function localRpcEndpoint(input: string): string | undefined {
  try {
    const url = new URL(input);
    return url.href === `http://127.0.0.1:${url.port}/` && url.port ? url.href : undefined;
  } catch { return undefined; }
}

/** Only the explicitly enabled local Anvil demo may register a policy-checked path.
 * No transaction bytes, pool choices or account identifiers come from the HTTP request. */
export async function localRouteService(env: NodeJS.ProcessEnv, lookup: Lookup) {
  if (env.FUSION_LOCAL_ROUTE_REGISTRATION !== "1") return;
  const url = localRpcEndpoint(env.LOCAL_BASE_RPC_URL ?? "");
  const loaded = await loadDepositDeployment(env);
  if (!url || loaded.kind === "error" || loaded.value.executionVersion !== 5 || loaded.value.routePolicyVersion !== 1)
    throw new Error("Expected an indexed local vault deployment and loopback RPC.");
  const manifest = loaded.value;
  const { factory, executor, implementation } = manifest.contracts;
  const provider = new JsonRpcProvider(url, undefined, { cacheTimeout: -1, pollingInterval: 150 });
  const registry = new Contract(factory, INDEX_FACTORY_ABI, provider);
  const routes = new Contract(executor, policyAbi, provider);
  const signer = await provider.getSigner(16);
  const fork = nodeInfo.parse(await provider.send("anvil_nodeInfo", [])).forkConfig;
  const origin = await provider.getBlock(fork.forkBlockNumber);
  if (fork.forkBlockNumber !== indexedFork.number || origin?.hash !== indexedFork.hash)
    throw new Error("Unexpected Base fork pin.");
  const pinned = await provider.getBlock(manifest.deploymentBlock);
  if (!pinned?.hash) throw new Error("Missing vault deployment block.");
  const pending = new Map<string, Promise<RouteStatus>>();
  const failed = new Map<string, { until: number; status: RouteStatus }>();
  let stopped = false;
  let writes = Promise.resolve();
  async function valid() {
    return (await provider.getNetwork()).chainId === 31337n &&
      (await provider.getBlock(manifest.deploymentBlock))?.hash === pinned?.hash &&
      same(await registry.executor(), executor) && same(await registry.implementation(), implementation) &&
      same(await registry.settlementToken(), manifest.settlementToken) && await registry.executionVersion() === 5n &&
      await routes.routePolicyVersion() === 1n && same(await routes.verifier(), signer.address);
  }
  if (!await valid()) throw new Error("Invalid local route deployment.");
  // Only share the in-flight, read-only work. The provider, deployment, policy
  // and probe amount are fixed for this service. Registration remains interactive.
  const probing = new Map<string, ReturnType<typeof discoverRoute>>();
  function probe(launch: ClankerLaunch, block: BlockRef) {
    const key = [block.hash, launch.token, launch.factory, launch.blockHash, launch.logIndex].join(":");
    const active = probing.get(key);
    if (active) return active;
    const discovery = discoverRoute(provider, launch, block).finally(() => probing.delete(key));
    probing.set(key, discovery);
    return discovery;
  }
  const reads: RouteReads = {
    forkBlock: fork.forkBlockNumber,
    busy: () => stopped || pending.size > 0,
    async head() {
      try {
        if (stopped || !await valid()) return err(wrong);
        const current = await provider.getBlock("latest");
        if (!current?.hash) return err(retry);
        return ok({ number: current.number, hash: current.hash, timestamp: current.timestamp });
      } catch {
        return err(retry);
      }
    },
    probe,
  };
  async function verify(token: string): Promise<RouteStatus> {
    const latest = await reads.head();
    if (latest.kind === "error") return latest.error;
    const block = latest.value;
    if (await routes.assetKind(token, { blockTag: block.number }) !== 0n)
      return { status: "ready", block: block.number, hash: block.hash };
    const result = await lookup(token);
    if (result.kind === "error") return retry;
    if (result.value.kind === "none") return { status: "unavailable", reason: "NO_LAUNCH" };
    const launch = result.value.value;
    if (launch.chainId !== 8453 || !same(launch.token, token)) return wrong;
    if (launch.blockNumber > fork.forkBlockNumber || await provider.getCode(token, block.number) === "0x")
      return { status: "unavailable", reason: "NOT_ON_FORK" };
    const candidate = await probe(launch, block);
    if (candidate.kind === "error") return candidate.error;
    const route = encodeExecutionRoute(candidate.value.route);
    const digest = keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [route]));
    const submit = writes.then(async (): Promise<RouteStatus> => {
      if (stopped || !await valid() || (await provider.getBlock(block.number))?.hash !== block.hash)
        return { status: "retry", reason: "BLOCK_REPLACED" };
      const fresh = await lookup(token);
      if (fresh.kind === "error" || fresh.value.kind !== "some" || fresh.value.value.blockHash !== launch.blockHash)
        return { status: "retry", reason: "BLOCK_REPLACED" };
      const next = await provider.getBlock("pending");
      if (!next) return retry;
      const args = [token, launch.factory, route, candidate.value.positionId, next.timestamp + 300];
      const writer = new Contract(executor, policyAbi, signer);
      await writer.registerRoute.staticCall(...args, { blockTag: "pending" });
      const tx = await writer.registerRoute(...args, { gasLimit: 2_000_000n });
      const mined = await tx.wait(1, 30_000);
      if (mined?.status !== 1 || (await provider.getBlock(mined.blockNumber))?.hash !== mined.blockHash ||
          await routes.routeDigest(token, { blockTag: mined.blockNumber }) !== digest) return retry;
      return { status: "ready", block: mined.blockNumber, hash: mined.blockHash };
    });
    writes = submit.then(() => undefined, () => undefined);
    return submit;
  }

  return {
    reads,
    async check(request: RouteRequest): Promise<RouteStatus> {
      if (stopped || request.chainId !== 31337 || !same(factory, request.factory) || !same(executor, request.executor) ||
          !addressSchema.safeParse(request.token).success) return wrong;
      const token = request.token.toLowerCase();
      const cached = failed.get(token);
      if (cached && cached.until > Date.now()) return cached.status;
      const active = pending.get(token);
      if (active) return active;
      if (pending.size >= 6) return { status: "retry", reason: "BUSY" };
      const run = verify(token).catch((error: unknown): RouteStatus => {
        const code = error && typeof error === "object" && "code" in error ? error.code : "UNKNOWN";
        console.warn("catalog.route.check", token, code);
        return code === "CALL_EXCEPTION" ? { status: "unavailable", reason: "UNSUPPORTED_POOL" } : retry;
      }).finally(() => pending.delete(token));
      pending.set(token, run);
      const status = await run;
      if (status.status !== "ready") {
        if (failed.size >= 512) failed.clear();
        failed.set(token, { until: Date.now() + (status.status === "retry" ? 3000 : 30_000), status });
      }
      return status;
    },
    async stop(draining?: Promise<void>) {
      stopped = true;
      await Promise.allSettled([...pending.values(), draining]);
      provider.destroy();
    },
  };
}
