import { z } from "zod";
import { err, ok, hashSchema, type Result } from "@fusion/catalog-contracts";
import type { BasePin } from "./baseFork";
import { localRpc } from "./runtimeConfig";

export interface ForkTarget {
  chainId: number;
  deploymentBlock: number;
  contracts: { factory: string };
  instance?: string;
  deploymentHash?: string;
}
const response = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.unknown() });
const info = z.object({ forkConfig: z.object({ forkBlockNumber: z.int() }) });
const metadata = z.object({ instanceId: hashSchema });
const block = z.object({ hash: hashSchema, number: z.string() });
type Failure = "RPC_UNREACHABLE" | "FORK_IDENTITY_MISMATCH" | "RPC_URL_INVALID" | "INDEX_HISTORY_UNAVAILABLE";

export async function verifyFork(
  url: string,
  timeoutMs: number,
  pin: BasePin,
  targets: readonly ForkTarget[],
  indexed: boolean,
): Promise<Result<void, Failure>> {
  if (!localRpc(url)) return err("RPC_URL_INVALID");
  const signal = AbortSignal.timeout(timeoutMs);
  const mismatch = err<Failure>("FORK_IDENTITY_MISMATCH");
  async function read(method: string, params: unknown[]) {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) return undefined;
    const parsed = response.safeParse(await res.json());
    return parsed.success ? parsed.data.result : undefined;
  }
  const hex = (number: number) => "0x" + number.toString(16);
  async function at(height: number) {
    const parsed = block.safeParse(await read("eth_getBlockByNumber", [hex(height), false]));
    return parsed.success && parsed.data.number === hex(height) ? parsed.data.hash : undefined;
  }
  try {
    if (
      !targets.length ||
      targets.some((t) => t.chainId !== 31337) ||
      (await read("eth_chainId", [])) !== "0x7a69"
    )
      return mismatch;
    const node = info.safeParse(await read("anvil_nodeInfo", []));
    if (
      !node.success ||
      node.data.forkConfig.forkBlockNumber !== pin.blockNumber ||
      (await at(pin.blockNumber)) !== pin.blockHash
    )
      return mismatch;
    if (indexed) {
      const height = hex(pin.blockNumber);
      const logs = await read("eth_getLogs", [
        { fromBlock: height, toBlock: height, address: targets[0].contracts.factory },
      ]);
      if (!Array.isArray(logs)) return err("INDEX_HISTORY_UNAVAILABLE");
    }
    for (const target of targets) {
      const hash = await at(target.deploymentBlock);
      if (!hash || (target.deploymentHash && hash !== target.deploymentHash)) return mismatch;
      const code = await read("eth_getCode", [target.contracts.factory, "latest"]);
      if (typeof code !== "string" || !/^0x([0-9a-f]{2})+$/i.test(code)) return mismatch;
      if (target.instance) {
        const result = metadata.safeParse(await read("anvil_metadata", []));
        if (!result.success || result.data.instanceId.toLowerCase() !== target.instance.toLowerCase())
          return mismatch;
      }
    }
    return ok(undefined);
  } catch {
    return err("RPC_UNREACHABLE");
  }
}
