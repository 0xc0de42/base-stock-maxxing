import { custom, http, type Address, type EIP1193Parameters, type Transport } from "viem";
import { validateFactoryBatch } from "./creation.js";

export function factoryTransport(url: string, factory: Address): Transport {
  const rpc = http(url, { retryCount: 0, timeout: 10_000 })({});
  return custom({
    async request(query: EIP1193Parameters): Promise<unknown> {
      const response: unknown = await rpc.request(query);
      if (query.method === "eth_getLogs") {
        const checked = validateFactoryBatch(response, factory);
        // A failed transport request must reject so Ponder retries the range.
        if (checked.kind === "error") throw new Error(checked.error.code);
      }
      return response;
    },
  });
}
