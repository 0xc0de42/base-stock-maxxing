import { Interface, type AbstractProvider } from "ethers";
import { FACTORY_ABI } from "./abi";
import { asAddress, sameAddress } from "./units";
import type { Address, BlockRef, DeploymentManifest } from "./types";

export interface RegistryMarket {
  token: Address;
  vault: Address;
  creator: Address;
  launchBlock: number;
  launchedAt?: number;
}
export function deploymentStart(manifest: DeploymentManifest): number {
  const receipt = manifest.receipts?.find((r) => r.contract === "FusionClankerFactory");
  const start = manifest.deploymentBlock ?? receipt?.blockNumber ?? manifest.block?.number;
  if (!Number.isSafeInteger(start) || (start as number) < 0)
    throw new Error("Manifest requires the factory deployment block for registry discovery");
  return start as number;
}
/** Factory events supply candidates; the backend separately verifies both registry mappings. */
export class RegistryDiscovery {
  private readonly iface = new Interface(FACTORY_ABI);
  private records: RegistryMarket[] = [];
  private last: BlockRef | null = null;
  private loading: Promise<void> = Promise.resolve();
  constructor(
    private readonly provider: AbstractProvider,
    private readonly manifest: DeploymentManifest,
  ) {}
  async load(block: BlockRef): Promise<RegistryMarket[]> {
    // Queue before yielding: three simultaneous callers must not resume from
    // the same previous promise and race to replace the registry checkpoint.
    const result = this.loading
      .catch(() => {})
      .then(async () => {
        await this.scan(block);
        return this.records.filter((r) => r.launchBlock <= block.number).map((r) => ({ ...r }));
      });
    this.loading = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private async scan(block: BlockRef): Promise<void> {
    const start = deploymentStart(this.manifest);
    if (start > block.number) throw new Error("Factory deployment is newer than this snapshot");
    if (this.last) {
      const check = await this.provider.getBlock(this.last.number);
      if (!check || check.hash !== this.last.hash) {
        this.last = null;
        this.records = [];
      }
    }
    if (this.last && this.last.number >= block.number) {
      const requested = await this.provider.getBlock(block.number);
      if (!requested || requested.hash !== block.hash)
        throw new Error("Chain reorganized during discovery; refresh the snapshot");
      return;
    }
    let from = this.last ? this.last.number + 1 : start;
    const next = [...this.records];
    const launchTimes = new Map<string, number | undefined>();
    const topic = this.iface.getEvent("PortfolioLaunched")!.topicHash;
    while (from <= block.number) {
      let to = Math.min(from + 1999, block.number);
      let logs;
      for (;;) {
        try {
          logs = await this.provider.getLogs({
            address: this.manifest.contracts.factory,
            topics: [topic],
            fromBlock: from,
            toBlock: to,
          });
          break;
        } catch (error) {
          if (to === from) throw error;
          to = from + Math.floor((to - from) / 2);
        }
      }
      for (const log of logs) {
        if (log.removed || !sameAddress(log.address, this.manifest.contracts.factory)) continue;
        const parsed = this.iface.parseLog(log);
        if (!parsed) continue;
        const token = asAddress(parsed.args.token),
          vault = asAddress(parsed.args.vault);
        if (next.some((r) => sameAddress(r.token, token))) continue;
        if (!launchTimes.has(log.blockHash)) {
          const header =
            log.blockNumber === block.number ? block : await this.provider.getBlock(log.blockNumber).catch(() => null);
          // A pruned or replaced header leaves the age unknown. The vault is verified separately.
          const verified = header && header.hash === log.blockHash && header.number === log.blockNumber;
          launchTimes.set(log.blockHash, verified ? header.timestamp : undefined);
        }
        next.push({
          token,
          vault,
          creator: asAddress(parsed.args.creator),
          launchBlock: log.blockNumber,
          launchedAt: launchTimes.get(log.blockHash),
        });
      }
      from = to + 1;
    }
    const end = await this.provider.getBlock(block.number);
    if (!end || end.hash !== block.hash) throw new Error("Chain reorganized during discovery; refresh the snapshot");
    this.records = next;
    this.last = block;
  }
}
