import { err, none, ok, type Result } from "@fusion/catalog-contracts";
import {
  BaseError,
  createPublicClient,
  http,
  isHex,
  keccak256,
  numberToHex,
  TimeoutError,
  type HttpTransportConfig,
} from "viem";
import { z } from "zod";
import { verifyDeployment, type BindingClient, type DeploymentFailure } from "../src/deployment.js";
import { blockHash } from "../src/sources.js";
import { parseLabel } from "../src/base/enrichment.js";
import { historicalLaunch, type Hint, type HistoricalLaunch } from "./historical-launch.js";
import type { ReaderConfig } from "./manifest.js";

export const multicall3 = "0xca11bde05977b3631167028862be2a173976ca11";

const header = z.object({
  hash: blockHash,
  number: z.bigint().positive().max(BigInt(Number.MAX_SAFE_INTEGER)),
  timestamp: z.bigint().positive().max(BigInt(Number.MAX_SAFE_INTEGER)),
});
export type VerifiedHead = z.output<typeof header>;
export type VerificationError =
  | DeploymentFailure
  | {
      code:
        "MULTICALL_CODE_MISMATCH" | "SETTLEMENT_CODE_MISMATCH" | "HEAD_UNAVAILABLE" | "RPC_TIMEOUT" | "HEAD_CHANGED";
    };
export type Fetcher = NonNullable<HttpTransportConfig["fetchFn"]>;

const metadata = z.object({
  chainId: z.literal(31337),
  instanceId: blockHash,
  forkedNetwork: z.object({ forkBlockNumber: z.int().positive() }).nullable(),
});

export function timedOut(error: unknown): boolean {
  return error instanceof BaseError && error.walk((cause) => cause instanceof TimeoutError) instanceof TimeoutError;
}

// Called only by the worker. No listener or RPC parameters are exposed to the API.
export function verification(config: ReaderConfig, fetchFn: Fetcher = fetch) {
  const { manifest } = config;
  const transport = http(config.rpcUrl, {
    methods: {
      include: [
        "eth_chainId",
        "anvil_metadata",
        "eth_getBlockByNumber",
        "eth_getTransactionReceipt",
        "eth_call",
        "eth_getCode",
      ],
    },
    retryCount: 0,
    timeout: 3_000,
    maxResponseBodySize: 1_048_576,
    fetchFn,
    fetchOptions: { redirect: "error", credentials: "omit" },
  });
  const client: BindingClient = createPublicClient({ transport, cacheTime: 0, ccipRead: false });
  const rpc = transport({});
  async function identity(): Promise<boolean> {
    const [chainId, raw] = await Promise.all([
      client.getChainId(),
      rpc.request({ method: "anvil_metadata", params: [] }),
    ]);
    const meta = metadata.safeParse(raw);
    if (chainId !== 31337 || !meta.success || meta.data.instanceId !== config.instanceId) return false;
    if (manifest.profile === "fixture") return meta.data.forkedNetwork === null;
    const pin = manifest.pin;
    if (meta.data.forkedNetwork?.forkBlockNumber !== pin.blockNumber) return false;
    const anchor = await client.getBlock({ blockNumber: BigInt(pin.blockNumber) });
    return anchor.number === BigInt(pin.blockNumber) && anchor.hash === pin.blockHash;
  }

  async function recheck(head: VerifiedHead, requireLatest = false): Promise<Result<void, VerificationError>> {
    try {
      if (!(await identity())) return err({ code: "FORK_IDENTITY_MISMATCH" });
      const canonical = requireLatest ? await client.getBlock() : await client.getBlock({ blockNumber: head.number });
      if (canonical.number !== head.number || canonical.hash !== head.hash || canonical.timestamp !== head.timestamp)
        return err({ code: "HEAD_CHANGED" });
      return ok(undefined);
    } catch (cause) {
      return err({ code: timedOut(cause) ? "RPC_TIMEOUT" : "HEAD_UNAVAILABLE" });
    }
  }

  // Check the deployment transactions from retained history and the approved
  // code at today's readable hash. Never ask for state at deployment height.
  async function verify(): Promise<Result<VerifiedHead, VerificationError>> {
    try {
      if (!(await identity())) return err({ code: "FORK_IDENTITY_MISMATCH" });
      const current = header.safeParse(await client.getBlock());
      if (!current.success) return err({ code: "HEAD_UNAVAILABLE" });
      const head = current.data;
      const at = { blockHash: head.hash, requireCanonical: true } as const;
      const [code, settlement] = await Promise.all([
        client.getCode({ ...at, address: multicall3 }),
        client.getCode({ ...at, address: manifest.sources[0].settlementToken }),
      ]);
      if (!code || keccak256(code) !== manifest.multicallCodeHash) return err({ code: "MULTICALL_CODE_MISMATCH" });
      if (!settlement || keccak256(settlement) !== manifest.settlementCodeHash)
        return err({ code: "SETTLEMENT_CODE_MISMATCH" });
      for (const source of manifest.sources) {
        const result = await verifyDeployment(client, head, source);
        if (result.kind === "error") return result;
      }
      const latest = await recheck(head);
      return latest.kind === "error" ? latest : ok(head);
    } catch (cause) {
      return err({ code: timedOut(cause) ? "RPC_TIMEOUT" : "HEAD_UNAVAILABLE" });
    }
  }
  // V5 launch logs omit both labels. A pruned fork only retains state at
  // its current head. Metadata is optional and never supplies route evidence.
  async function labels(token: string) {
    const current = header.safeParse(await client.getBlock());
    if (!current.success) return;
    const at = { blockHash: current.data.hash, requireCanonical: true };
    async function read(data: string, limit: number) {
      try {
        const value = await rpc.request({
          method: "eth_call",
          params: [{ to: token, data, gas: "0x30d40" }, at],
        });
        return isHex(value) && value.length <= 4096 ? parseLabel(value, limit) : none<string>();
      } catch (cause) {
        if (!(cause instanceof BaseError)) throw cause;
        return none<string>();
      }
    }
    const [name, symbol] = await Promise.all([read("0x06fdde03", 256), read("0x95d89b41", 64)]);
    return { name, symbol };
  }

  async function historical(
    hint: Hint,
  ): Promise<
    Result<
      HistoricalLaunch,
      VerificationError | { code: "INVALID_HISTORICAL_LAUNCH" | "POST_PIN" | "UNSUPPORTED_FACTORY" }
    >
  > {
    try {
      if (manifest.profile === "fixture" || !(await identity())) return err({ code: "FORK_IDENTITY_MISMATCH" });
      const receipt = await rpc.request({ method: "eth_getTransactionReceipt", params: [hint.transaction] });
      const launch = await historicalLaunch(config.scopeId, manifest.pin, hint, receipt, (height) =>
        rpc.request({ method: "eth_getBlockByNumber", params: [numberToHex(height), false] }),
      );
      if (launch.kind === "ok" && launch.value.launch.version === "v5") {
        const fields = await labels(launch.value.launch.token);
        if (fields) launch.value.launch = { ...launch.value.launch, ...fields };
      }
      if (launch.kind === "ok" && !(await identity())) return err({ code: "FORK_IDENTITY_MISMATCH" });
      return launch;
    } catch (cause) {
      return err({ code: timedOut(cause) ? "RPC_TIMEOUT" : "HEAD_UNAVAILABLE" });
    }
  }

  return { verify, recheck, historical };
}
