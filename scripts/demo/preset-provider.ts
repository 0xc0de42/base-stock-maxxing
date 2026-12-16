import { JsonRpcProvider, isCallException, type TransactionRequest } from "ethers";
import { setTimeout as sleep } from "node:timers/promises";

/** Anvil can forward an immediate receipt lookup for an unmined local hash
 * to the archive RPC. Wait for local automining before starting receipt checks.
 * The index client still checks the actual receipt and its canonical block. */
export class PresetProvider extends JsonRpcProvider {
  private readonly submitted = new Map<string, number>();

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
