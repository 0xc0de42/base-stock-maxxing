import { AbiCoder, Contract, JsonRpcProvider, isError, keccak256 } from "ethers";
import { z } from "zod";
import {
  addressSchema,
  err,
  none,
  ok,
  some,
  type Option,
  type Result,
  type RouteRequest,
  type RouteStatus,
} from "@fusion/catalog-contracts";
import { INDEX_FACTORY_ABI, ROUTE_TUPLE } from "../../../../packages/fusion-read/src/indexAbi";
import { encodeExecutionRoute } from "../../../../packages/fusion-read/src/executionRoutes";
import { StrategyWiringError, verifyStrategyWiring } from "../../../../packages/fusion-read/src/strategyWiring";
import type { BasePin } from "../../../../packages/fusion-read/src/baseFork";
import type { BlockRef } from "../../../../packages/fusion-read/src/types";
import { matchesStrategyInstance, isStrategyEndpoint } from "../../assets/indexedFork";
import { loadDepositDeployment, type DeploymentError } from "../../assets/deployment";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../../config/constants";
import type { BackendEnv } from "../../config/env";
import type { Logger } from "../../config/logger";
import type { ClankerLaunch, IndexResult } from "../indexer/contract";
import { contractReverted } from "./revert";
import { discoverRoute, type Registration, type RouteFailure } from "./discovery";
import type { RouteReads } from "./sweep";

const policyAbi = [
  "event RouteRegistered(address indexed asset,address indexed issuer,bytes32 indexed digest,uint256 positionId)",
  "function routePolicyVersion() view returns(uint256)",
  "function verifier() view returns(address)",
  "function routeDigest(address) view returns(bytes32)",
  "function assetKind(address) view returns(uint8)",
  `function registerRoute(address,address,${ROUTE_TUPLE},uint256,uint256)`,
];
const nodeInfo = z.object({ forkConfig: z.object({ forkBlockNumber: z.coerce.number().int().positive() }) });
const wrong = { status: "unavailable", reason: "WRONG_DEPLOYMENT" } as const;
const retry = { status: "retry", reason: "RPC_FAILURE" } as const;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
type Lookup = (address: string) => Promise<IndexResult<Option<ClankerLaunch>>>;
const connect = (url: string, pollingInterval: number) =>
  new JsonRpcProvider(url, undefined, { cacheTimeout: -1, pollingInterval });

/** Why route registration can't start. The start of the process fails with this code. */
export type RouteStartError =
  | DeploymentError["code"]
  | "ROUTE_RPC_NOT_LOCAL"
  | "ROUTE_RPC_NOT_STRATEGY"
  | "ROUTE_DEPLOYMENT_UNSUPPORTED"
  | "ROUTE_FORK_MISMATCH"
  | "ROUTE_DEPLOYMENT_BLOCK_MISSING"
  | "ROUTE_DEPLOYMENT_UNVERIFIED";

export interface RouteService {
  /** The factory whose routes this service registers, in lowercase. */
  deploymentId: string;
  reads: RouteReads;
  check(request: RouteRequest): Promise<RouteStatus>;
  /** Waits for the open checks and for `draining`, then closes the RPC client. */
  stop(draining?: Promise<void>): Promise<void>;
}

function localRpcEndpoint(input: string): Option<string> {
  if (!URL.canParse(input)) return none();
  const { href, port } = new URL(input);
  return port && href === `http://127.0.0.1:${port}/` ? some(href) : none();
}

/** Only the explicitly enabled local Anvil demo may register a policy-checked path; otherwise there is no service.
 * No transaction bytes, pool choices or account identifiers come from the HTTP request. */
export async function localRouteService(
  config: BackendEnv,
  pin: BasePin,
  logger: Logger,
  { lookup, openProvider = connect }: { lookup: Lookup; openProvider?: typeof connect },
): Promise<Result<Option<RouteService>, RouteStartError>> {
  if (config.FUSION_LOCAL_ROUTE_REGISTRATION !== "1") return ok(none());
  const endpoint = localRpcEndpoint(config.RPC_URL);
  if (endpoint.kind === "none") return err("ROUTE_RPC_NOT_LOCAL");
  const loaded = await loadDepositDeployment(config, pin);
  if (loaded.kind === "error") return err(loaded.error.code);
  const manifest = loaded.value;
  if (manifest.issuanceModel !== "clanker-vault" || manifest.routePolicyVersion !== 1)
    return err("ROUTE_DEPLOYMENT_UNSUPPORTED");
  if (manifest.executionVersion === 6 && !isStrategyEndpoint(endpoint.value, config))
    return err("ROUTE_RPC_NOT_STRATEGY");
  const { factory, executor, implementation } = manifest.contracts;
  const provider = openProvider(endpoint.value, config.ROUTE_POLL_INTERVAL_MS);
  function refuse(code: RouteStartError) {
    provider.destroy();
    return err(code);
  }
  const registry = new Contract(factory, INDEX_FACTORY_ABI, provider);
  const routes = new Contract(executor, policyAbi, provider);
  const signer = await provider.getSigner(16);
  const node = nodeInfo.safeParse(await provider.send("anvil_nodeInfo", []));
  if (!node.success) return refuse("ROUTE_FORK_MISMATCH");
  const fork = node.data.forkConfig;
  const origin = await provider.getBlock(fork.forkBlockNumber);
  if (fork.forkBlockNumber !== pin.blockNumber || origin?.hash !== pin.blockHash) return refuse("ROUTE_FORK_MISMATCH");
  const pinned = await provider.getBlock(manifest.deploymentBlock);
  if (!pinned?.hash) return refuse("ROUTE_DEPLOYMENT_BLOCK_MISSING");
  const pending = new Map<string, Promise<RouteStatus>>();
  const failed = new Map<string, { until: number; status: RouteStatus }>();
  let stopped = false;
  let writes = Promise.resolve();
  async function valid(blockTag: number) {
    const at = { blockTag };
    if (
      (await provider.getBlock(manifest.deploymentBlock))?.hash !== pinned?.hash ||
      (await provider.getBlock(fork.forkBlockNumber))?.hash !== pin.blockHash ||
      !same(await routes.verifier(at), signer.address)
    )
      return false;
    if (manifest.executionVersion === 6) {
      if (!(await matchesStrategyInstance(provider, manifest.instance))) return false;
      await verifyStrategyWiring(provider, manifest, blockTag);
      return true;
    }
    return (
      (await provider.getNetwork()).chainId === BigInt(manifest.chainId) &&
      (await registry.issuanceModel(at)) === manifest.issuanceModel &&
      same(await registry.executor(at), executor) &&
      same(await registry.implementation(at), implementation) &&
      same(await registry.settlementToken(at), manifest.settlementToken) &&
      (await registry.executionVersion(at)) === BigInt(manifest.executionVersion) &&
      (await routes.routePolicyVersion(at)) === 1n
    );
  }
  // Only share the in-flight, read-only work. The provider, deployment, policy
  // and probe amount are fixed for this service. Registration remains interactive.
  const probing = new Map<string, ReturnType<typeof checkedRoute>>();
  async function checkedRoute(launch: ClankerLaunch, block: BlockRef): Promise<Result<Registration, RouteFailure>> {
    const candidate = await discoverRoute(provider, launch, block);
    if (candidate.kind === "error")
      return candidate.error.status === "failed" ? readFailed("probe", candidate.error.cause) : err(candidate.error);
    const route = encodeExecutionRoute(candidate.value.route);
    const at = { blockTag: block.number };
    const unsupported = { status: "unavailable", reason: "UNSUPPORTED_POOL" } as const;
    try {
      const kind: unknown = await routes.assetKind(launch.token, at);
      if (kind === 0n) {
        // Let the deployed validator check both directions without sending a transaction.
        await routes.registerRoute.staticCall(
          launch.token,
          launch.factory,
          route,
          candidate.value.positionId,
          block.timestamp + 300,
          { ...at, from: signer.address },
        );
      } else {
        const digest = keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [route]));
        if ((await routes.routeDigest(launch.token, at)) !== digest) return err(unsupported);
      }
      if ((await provider.getBlock(block.number))?.hash !== block.hash)
        return err({ status: "retry", reason: "BLOCK_REPLACED" });
      return candidate;
    } catch (error) {
      return contractReverted(error) ? err(unsupported) : readFailed("probe", error);
    }
  }
  function probe(launch: ClankerLaunch, block: BlockRef) {
    const key = [block.hash, launch.token, launch.factory, launch.blockHash, launch.logIndex].join(":");
    const active = probing.get(key);
    if (active) return active;
    const discovery = checkedRoute(launch, block).finally(() => probing.delete(key));
    probing.set(key, discovery);
    return discovery;
  }
  async function head(): ReturnType<RouteReads["head"]> {
    try {
      const current = await provider.getBlock("latest");
      if (!current?.hash) return err(retry);
      if (stopped || !(await valid(current.number))) return err(wrong);
      if ((await provider.getBlock(current.number))?.hash !== current.hash)
        return err({ status: "retry", reason: "BLOCK_REPLACED" });
      return ok({ number: current.number, hash: current.hash, timestamp: current.timestamp });
    } catch (error) {
      if (error instanceof StrategyWiringError || isError(error, "BAD_DATA") || contractReverted(error))
        return err(wrong);
      return err(retry);
    }
  }
  function readFailed(read: "registered" | "onChain" | "probe", error: unknown) {
    logger.warn("catalog.route.read.failed", { read, error });
    return err(retry);
  }
  let checking: ReturnType<typeof head> | undefined;
  const reads: RouteReads = {
    forkBlock: fork.forkBlockNumber,
    busy: () => stopped || pending.size > 0,
    async registered(tokens, block) {
      try {
        const topics = routes.interface.encodeFilterTopics("RouteRegistered", [tokens]);
        const logs = await provider.getLogs({
          address: executor,
          topics,
          fromBlock: manifest.deploymentBlock,
          toBlock: block.number,
        });
        return ok(new Set(logs.map((log) => "0x" + log.topics[1].slice(-40).toLowerCase())));
      } catch (error) {
        return readFailed("registered", error);
      }
    },
    async onChain(block) {
      try {
        return ok((await provider.getBlock(block.number))?.hash === block.hash);
      } catch (error) {
        return readFailed("onChain", error);
      }
    },
    head: () =>
      (checking ??= head().finally(() => {
        checking = undefined;
      })),
    probe,
  };
  if ((await reads.head()).kind === "error") return refuse("ROUTE_DEPLOYMENT_UNVERIFIED");
  async function verify(token: string, block: BlockRef, submitting: () => void): Promise<RouteStatus> {
    const kind: unknown = await routes.assetKind(token, { blockTag: block.number });
    if (kind === 1n) {
      if ((await provider.getBlock(block.number))?.hash !== block.hash)
        return { status: "retry", reason: "BLOCK_REPLACED" };
      return { status: "ready", block: block.number, hash: block.hash };
    }
    const result = await lookup(token);
    if (result.kind === "error")
      return result.error.code === "INDEXING" ? { status: "retry", reason: "INDEXING" } : retry;
    if (result.value.kind === "none") return { status: "unavailable", reason: "NO_LAUNCH" };
    const launch = result.value.value;
    if (launch.chainId !== BASE_CHAIN_ID || !same(launch.token, token)) return wrong;
    if (launch.blockNumber > fork.forkBlockNumber || (await provider.getCode(token, block.number)) === "0x")
      return { status: "unavailable", reason: "NOT_ON_FORK" };
    const candidate = await probe(launch, block);
    if (candidate.kind === "error") return candidate.error;
    const route = encodeExecutionRoute(candidate.value.route);
    const digest = keccak256(AbiCoder.defaultAbiCoder().encode([ROUTE_TUPLE], [route]));
    if (kind !== 0n) {
      if ((await provider.getBlock("latest"))?.hash !== block.hash)
        return { status: "retry", reason: "BLOCK_REPLACED" };
      return { status: "ready", block: block.number, hash: block.hash };
    }
    const submit = writes.then(async (): Promise<RouteStatus> => {
      const latest = await reads.head();
      if (latest.kind === "error") return latest.error;
      if (stopped || latest.value.hash !== block.hash) return { status: "retry", reason: "BLOCK_REPLACED" };
      const fresh = await lookup(token);
      if (
        fresh.kind === "error" ||
        fresh.value.kind !== "some" ||
        fresh.value.value.blockHash !== launch.blockHash ||
        fresh.value.value.transactionHash !== launch.transactionHash ||
        fresh.value.value.logIndex !== launch.logIndex ||
        (await provider.getBlock("latest"))?.hash !== block.hash
      )
        return { status: "retry", reason: "BLOCK_REPLACED" };
      const next = await provider.getBlock("pending");
      if (!next) return retry;
      const args = [token, launch.factory, route, candidate.value.positionId, next.timestamp + 300];
      const writer = new Contract(executor, policyAbi, signer);
      await writer.registerRoute.staticCall(...args, { blockTag: "pending" });
      submitting();
      const tx = await writer.registerRoute(...args, { gasLimit: 2_000_000n });
      const mined = await tx.wait(1, 30_000);
      if (
        mined?.status !== 1 ||
        (await provider.getBlock(mined.blockNumber))?.hash !== mined.blockHash ||
        (await routes.routeDigest(token, { blockTag: mined.blockNumber })) !== digest
      )
        return retry;
      return { status: "ready", block: mined.blockNumber, hash: mined.blockHash };
    });
    writes = submit.then(
      () => undefined,
      () => undefined,
    );
    return submit;
  }

  const service: RouteService = {
    deploymentId: factory.toLowerCase(),
    reads,
    async check(request) {
      if (
        stopped ||
        request.chainId !== ANVIL_CHAIN_ID ||
        !same(factory, request.factory) ||
        !same(executor, request.executor) ||
        !addressSchema.safeParse(request.token).success
      )
        return wrong;
      const token = request.token.toLowerCase();
      const latest = await reads.head();
      if (latest.kind === "error")
        return latest.error.status === "retry" ? { ...latest.error, submission: "not_attempted" } : latest.error;
      if (stopped) return wrong;
      const key = latest.value.hash + ":" + token;
      const cached = failed.get(key);
      if (cached && cached.until > Date.now()) return cached.status;
      const active = pending.get(key);
      if (active) return active;
      if (pending.size >= 6) return { status: "retry", reason: "BUSY" };
      let attempted = false;
      const run = verify(token, latest.value, () => {
        attempted = true;
      })
        .catch((error: unknown): RouteStatus => {
          const code = error && typeof error === "object" && "code" in error ? error.code : "UNKNOWN";
          logger.warn("catalog.route.check", { token, code });
          if (attempted) return retry;
          return contractReverted(error) ? { status: "unavailable", reason: "UNSUPPORTED_POOL" } : retry;
        })
        .then((status): RouteStatus => {
          // Only the request that owns the submission can attest that no
          // transaction was attempted. Preserve this distinction on cache hits.
          return !attempted && status.status === "retry" ? { ...status, submission: "not_attempted" } : status;
        })
        .finally(() => pending.delete(key));
      pending.set(key, run);
      const status = await run;
      if (status.status !== "ready") {
        if (failed.size >= 512) failed.clear();
        failed.set(key, { until: Date.now() + (status.status === "retry" ? 3000 : 30_000), status });
      }
      return status;
    },
    async stop(draining) {
      stopped = true;
      await Promise.allSettled([...pending.values(), checking, draining]);
      provider.destroy();
    },
  };
  return ok(some(service));
}
