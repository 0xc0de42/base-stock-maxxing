import { JsonRpcProvider, isCallException, type JsonRpcPayload, type TransactionRequest } from "ethers";
import { setTimeout as sleep } from "node:timers/promises";

/** Anvil can forward an immediate receipt lookup for an unmined local hash
 * to the archive RPC. Wait for local automining before starting receipt checks.
 * The index client still checks the actual receipt and its canonical block. */
export class PresetProvider extends JsonRpcProvider {
  private readonly submitted = new Map<string, number>();

  private reads?: SeedReads;

  scheduleSeedReads(width: number) {
    this.reads = new SeedReads(width);
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]) {
    // Only split known read-only batches. Never reorder writes or unknown methods.
    if (!this.reads || !Array.isArray(payload) ||
        !payload.every(call => ["eth_call", "eth_chainId", "eth_getBlockByNumber", "eth_estimateGas"].includes(call.method)))
      return super._send(payload);
    const pinned = payload.filter(call => pinnedCall(call.method, call.params));
    if (!pinned.length || pinned.length === payload.length) return super._send(payload);
    const other = payload.filter(call => !pinnedCall(call.method, call.params));
    const results = await Promise.allSettled([super._send(pinned), super._send(other)]);
    return results.flatMap(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }

  // A cold fork can drop an estimate even after a successful simulation.
  // Retry only this read. The client still revalidates the quote before signing.
  override async estimateGas(tx: TransactionRequest): Promise<bigint> {
    try {
      return await super.estimateGas(tx);
    } catch (cause) {
      if (!isCallException(cause) || cause.data !== null || cause.revert ||
          cause.action !== "estimateGas") throw cause;
      console.warn("No revert data from fork gas estimate. Retrying the estimate once.");
      await sleep(500);
      return super.estimateGas(tx);
    }
  }

  override async send(method: string, params: unknown[] | Record<string, unknown>): Promise<unknown> {
    if (this.reads && pinnedCall(method, params))
      return this.reads.run(JSON.stringify(params), () => super.send(method, params));
    if (method !== "eth_sendTransaction") return super.send(method, params);
    const before = await this.getBlockNumber();
    const hash: unknown = await super.send(method, params);
    // Let the transaction tracker journal the hash before waiting for a block.
    if (typeof hash === "string") this.submitted.set(hash, before);
    return hash;
  }

  override async getTransactionReceipt(hash: string) {
    const before = this.submitted.get(hash);
    if (before !== undefined) {
      const until = Date.now() + 180_000;
      while (await this.getBlockNumber() <= before) {
        if (Date.now() >= until) throw new Error(`Anvil has not mined ${hash}. Check the receipt before resuming.`);
        await sleep(250);
      }
      this.submitted.delete(hash);
    }
    return super.getTransactionReceipt(hash);
  }
}

function pinnedCall(method: string, params: unknown) {
  return method === "eth_call" && Array.isArray(params) && typeof params[1] === "string" &&
    /^0x[0-9a-f]+$/i.test(params[1]);
}

// A permit covers one RPC, never a nested operation waiting for other reads.
// Share identical requests only until completion, including the sender and block tag.
export class SeedReads {
  private readonly active = new Map<string, Promise<unknown>>();
  private readonly waiting: Array<() => void> = [];
  constructor(private available: number) {
    if (!Number.isSafeInteger(available) || available < 1) throw new RangeError("Invalid RPC concurrency");
  }

  run(key: string, read: () => Promise<unknown>) {
    const existing = this.active.get(key);
    if (existing) return existing;
    const permit = this.available > 0
      ? Promise.resolve(this.available--)
      : new Promise<void>(resolve => this.waiting.push(resolve));
    const pending = permit.then(() => read()).finally(() => {
      this.active.delete(key);
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    });
    this.active.set(key, pending);
    return pending;
  }
}
